import type { PostImageAssociation } from './postImages';

const PHOTO_PATH = '/photos/photos/';
const SESSION_QUERY_KEYS = new Set([
	'_loomly_session', 'access_token', 'auth_token', 'authorization', 'cookie', 'csrf_token', 'password', 'session',
]);
const PHOTO_SOURCES = ['original_url', 'url', 'large_url', 'instagram_url', 'medium_url', 'small_url', 'thumb_url'] as const;

export interface ImageSource {
	url: string;
	variant: (typeof PHOTO_SOURCES)[number];
}

export function approvedImageUrl(raw: unknown): string | undefined {
	if (typeof raw !== 'string' || raw.length > 8192 || !/^https:\/\//i.test(raw) || /[\s\\\x00-\x1f\x7f]/u.test(raw)) {
		return undefined;
	}
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return undefined;
	}
	if (url.username || url.password || url.hash
		|| [...url.searchParams.keys()].some((key) => SESSION_QUERY_KEYS.has(key.toLowerCase()))) return undefined;
	const cdn = url.origin === 'https://imagecdn.loomly.com' && url.pathname.startsWith(PHOTO_PATH);
	const originals = url.origin === 'https://s3.amazonaws.com' && url.pathname.startsWith('/calendy' + PHOTO_PATH);
	return cdn || originals ? raw : undefined;
}

export function getImageSources(association: PostImageAssociation): ImageSource[] {
	const sources = new Map<string, ImageSource>();
	for (const variant of PHOTO_SOURCES) {
		for (const record of [association.asset, association.raw]) {
			const url = approvedImageUrl(record?.[variant]);
			if (url && !sources.has(url)) sources.set(url, { url, variant });
		}
	}
	return [...sources.values()];
}

export function getImageSource(association: PostImageAssociation): ImageSource | undefined {
	return getImageSources(association)[0];
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);

export function imageFormat(data: Buffer): { mimeType: string; extension: string } | undefined {
	if (data.subarray(0, 3).equals(JPEG_SIGNATURE)) return { mimeType: 'image/jpeg', extension: 'jpg' };
	if (data.subarray(0, 8).equals(PNG_SIGNATURE)) return { mimeType: 'image/png', extension: 'png' };
	const gifHeader = data.toString('ascii', 0, 6);
	if (gifHeader === 'GIF87a' || gifHeader === 'GIF89a') return { mimeType: 'image/gif', extension: 'gif' };
	if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') {
		return { mimeType: 'image/webp', extension: 'webp' };
	}
	return undefined;
}

export function imageFilename(name: string | undefined, attachmentId: number, extension: string): string {
	const basename = name?.split(/[\\/]/u).at(-1)?.replace(/\.[^.]{1,10}$/u, '')
		.replace(/[^\p{L}\p{N}_.-]/gu, '_').replace(/^\.+/u, '').slice(0, 140);
	return `${basename || `loomly-${attachmentId}`}.${extension}`;
}
