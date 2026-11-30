import type { INodeProperties, INodePropertyOptions } from 'n8n-workflow';
import { LOOMLY_SERVICES } from './client';

const resources: INodePropertyOptions[] = [
	{ name: 'Attachment', value: 'attachment' },
	{ name: 'Calendar', value: 'calendar' },
	{ name: 'Comment', value: 'comment' },
	{ name: 'Event', value: 'event' },
	{ name: 'History', value: 'history' },
	{ name: 'Label', value: 'label' },
	{ name: 'Post', value: 'post' },
];

const operations: Record<string, INodePropertyOptions[]> = {
	attachment: [
		{ name: 'Download PDF', value: 'download', action: 'Download a comment PDF' },
		{ name: 'Download Post Images', value: 'downloadPostImages', action: 'Download images from a post' },
	],
	calendar: [{ name: 'List', value: 'list', action: 'List calendars' }],
	comment: [
		{ name: 'Add', value: 'add', action: 'Add an internal comment' },
		{ name: 'List', value: 'list', action: 'List internal comments' },
		{ name: 'Reply', value: 'reply', action: 'Reply to an internal comment' },
	],
	event: [{ name: 'Send Webhook', value: 'sendWebhook', action: 'Send a Loomly event to a webhook' }],
	history: [{ name: 'List', value: 'list', action: 'List post history' }],
	label: [{ name: 'List', value: 'list', action: 'List calendar labels' }],
	post: [
		{ name: 'Change Draft State', value: 'changeState', action: 'Change a draft state' },
		{ name: 'Create Draft', value: 'create', action: 'Create a draft' },
		{ name: 'Get', value: 'get', action: 'Get a post' },
		{ name: 'List', value: 'list', action: 'List posts in a calendar' },
		{ name: 'Prepare Update', value: 'prepare', action: 'Prepare a post update' },
		{ name: 'Update', value: 'update', action: 'Update a post' },
	],
};

const show = (resource: string, ...operation: string[]) => ({ show: { resource: [resource], operation } });
const numberOption = (displayName: string, name: string, value: number, minValue: number, maxValue: number): INodeProperties => ({
	displayName, name, type: 'number', default: value, typeOptions: { minValue, maxValue },
});

export const properties: INodeProperties[] = [
	{ displayName: 'Resource', name: 'resource', type: 'options', noDataExpression: true, options: resources, default: 'post' },
	...Object.entries(operations).map(([resource, options]): INodeProperties => ({
		displayName: 'Operation', name: 'operation', type: 'options', noDataExpression: true,
		displayOptions: { show: { resource: [resource] } },
		options, default: resource === 'post' ? 'list' : options[0].value,
	})),
	{
		displayName: 'Calendar ID', name: 'calendarId', type: 'string', required: true, default: '',
		description: 'Calendar ID from a Loomly URL or the List Calendars operation',
		displayOptions: { hide: { resource: ['calendar', 'event'] } },
	},
	{
		displayName: 'Post ID', name: 'postId', type: 'string', required: true, default: '',
		description: 'Post ID from a Loomly URL or the List Posts operation',
		displayOptions: { show: { resource: ['attachment', 'comment', 'history'] } },
	},
	{
		displayName: 'Post ID', name: 'postId', type: 'string', required: true, default: '',
		description: 'Post ID from a Loomly URL or the List Posts operation',
		displayOptions: show('post', 'get', 'prepare', 'update', 'changeState'),
	},
	{
		displayName: 'Event', name: 'eventPayload', type: 'json', required: true, default: '={{ $json }}',
		description: 'A Loomly event from the output of Loomly Trigger',
		displayOptions: show('event', 'sendWebhook'),
	},
	{
		displayName: 'Options', name: 'listOptions', type: 'collection', placeholder: 'Add Option', default: {},
		displayOptions: show('post', 'list'),
		options: [
			{ ...numberOption('Month', 'month', 1, 1, 12), description: 'Required together with Year. An omitted month uses the calendar’s default view.' },
			{ ...numberOption('Year', 'year', new Date().getUTCFullYear(), 1, 9999), description: 'Required together with Month' },
			{ ...numberOption('Start Page', 'page', 1, 1, 1000), description: 'Used when reading a single page' },
			{ displayName: 'Read All Pages', name: 'allPages', type: 'boolean', default: false, description: 'Whether to read until an empty page or the page limit. Requires an explicit month and year.' },
			{ ...numberOption('Maximum Pages', 'maxPages', 20, 1, 100), description: 'Maximum requests when reading all pages' },
			{ displayName: 'State', name: 'state', type: 'options', default: '', options: [
				{ name: 'Any', value: '' }, { name: 'Approved', value: 'approved' }, { name: 'Canceled', value: 'canceled' },
				{ name: 'Draft', value: 'draft' }, { name: 'Failed', value: 'failed' }, { name: 'Passed', value: 'passed' },
				{ name: 'Pending Approval', value: 'pending_approval' }, { name: 'Published', value: 'published' },
				{ name: 'Requires Edits', value: 'requires_edits' }, { name: 'Scheduled', value: 'scheduled' },
			] },
			{ displayName: 'Subject Contains', name: 'query', type: 'string', default: '' },
		],
	},
	{
		displayName: 'Subject', name: 'subject', type: 'string', default: '', displayOptions: show('post', 'create'),
	},
	{
		displayName: 'Copy', name: 'copy', type: 'string', typeOptions: { rows: 4 }, default: '', displayOptions: show('post', 'create'),
	},
	{
		displayName: 'Channels', name: 'services', type: 'multiOptions', default: [], displayOptions: show('post', 'create'),
		options: LOOMLY_SERVICES.map((value) => ({
			name: ({ bluesky: 'Bluesky', custom_channel: 'Custom Channel', linkedin: 'LinkedIn', tiktok: 'TikTok', twitter: 'X (Twitter)', youtube: 'YouTube' } as Record<string, string>)[value]
				?? value.charAt(0).toUpperCase() + value.slice(1),
			value,
		})),
	},
	{
		displayName: 'Date', name: 'date', type: 'dateTime', default: '', displayOptions: show('post', 'create'),
		description: 'Optional planned date. The new post remains a draft.',
	},
	{
		displayName: 'Additional Draft Fields', name: 'draftFields', type: 'json', default: '{}',
		description: 'Additional supported fields such as label_ids and channel copy overrides',
		displayOptions: show('post', 'create'),
	},
	{
		displayName: 'Changes', name: 'changes', type: 'json', required: true, default: '{}',
		description: 'JSON containing the fields to change, for example {"copy":"New caption","label_ids":[123]}',
		displayOptions: show('post', 'prepare', 'update'),
	},
	{
		displayName: 'Expected Revision', name: 'revision', type: 'string', default: '',
		description: 'Optional revision from Prepare Update. A stale revision prevents the write.',
		displayOptions: show('post', 'update'),
	},
	{
		displayName: 'Target State', name: 'targetState', type: 'options', default: 'pending_approval',
		options: [{ name: 'Pending Approval', value: 'pending_approval' }, { name: 'Scheduled', value: 'scheduled' }],
		description: 'Scheduled requires existing future dates for all selected channels',
		displayOptions: show('post', 'changeState'),
	},
	{
		displayName: 'Comment ID', name: 'commentId', type: 'string', required: true, default: '', displayOptions: show('comment', 'reply'),
	},
	{
		displayName: 'Body', name: 'body', type: 'string', typeOptions: { rows: 4 }, required: true, default: '',
		displayOptions: show('comment', 'add', 'reply'),
	},
	{
		displayName: 'Visibility', name: 'visibility', type: 'options', default: 'inherit',
		options: [{ name: 'Same as Source Comment', value: 'inherit' }, { name: 'Calendar Collaborators', value: 'public' }, { name: 'Private', value: 'private' }],
		displayOptions: show('comment', 'reply'),
	},
	{
		displayName: 'Private Comment', name: 'privateComment', type: 'boolean', default: false,
		description: 'Whether to restrict the comment according to Loomly’s private commenting rules',
		displayOptions: show('comment', 'add'),
	},
	{
		displayName: 'Attachment ID', name: 'attachmentId', type: 'string', required: true, default: '', displayOptions: show('attachment', 'download'),
		description: 'The attachment_id from an internal comment',
	},
	{
		displayName: 'Media Source', name: 'mediaSource', type: 'options', default: 'effective',
		options: [
			{ name: 'Custom Channel (Effective)', value: 'effective', description: 'Use Custom Channel images or the general images it inherits' },
			{ name: 'General', value: 'general', description: 'Use the images in the post’s generic content' },
		],
		displayOptions: show('attachment', 'downloadPostImages'),
	},
	{
		displayName: 'Attachment ID', name: 'attachmentId', type: 'string', default: '',
		description: 'The attachment_id from an image reference. Leave empty to download every image from the selected source.',
		displayOptions: show('attachment', 'downloadPostImages'),
	},
	{
		displayName: 'Output Binary Field', name: 'binaryProperty', type: 'string', required: true, default: 'data',
		displayOptions: show('attachment', 'download', 'downloadPostImages'),
	},
	{
		displayName: 'Action Filter', name: 'actionFilter', type: 'string', default: '',
		description: 'Exact Loomly action such as change_state, change_details or comment',
		displayOptions: show('history', 'list'),
	},
	{
		displayName: 'Include Private Comments', name: 'includePrivate', type: 'boolean', default: false,
		description: 'Whether to include comments whose private visibility is confirmed',
		displayOptions: { show: { resource: ['attachment', 'comment', 'history'], operation: ['list', 'download'] } },
	},
];
