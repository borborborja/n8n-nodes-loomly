import type { IDataObject } from 'n8n-workflow';
import { getImageSource } from './imageStorage';

export interface PostImageRef extends IDataObject {
	attachment_id: number;
	media_id?: number;
	file_name?: string;
	url?: string;
}

export interface PostImageAssociation {
	ref: PostImageRef;
	raw: IDataObject;
	asset?: IDataObject;
}

export type PostMediaMode = 'inherit' | 'custom' | 'unavailable';

export interface PostImageAssociations {
	mediaMode: PostMediaMode;
	effectiveAttachments: IDataObject[] | null;
	effectiveImages: PostImageAssociation[] | null;
	generalImages: PostImageAssociation[] | null;
}

interface PostImagesProjection extends IDataObject {
	images: PostImageRef[] | null;
	general_images: PostImageRef[] | null;
	media_mode: PostMediaMode;
	media_status: 'known' | 'unavailable';
	has_media?: boolean;
	media_count?: number;
}

function isRecord(value: unknown): value is IDataObject {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asId(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function attachments(value: unknown): IDataObject[] | null {
	return Array.isArray(value) && value.every(isRecord) ? value : null;
}

function fileName(value: unknown): string | undefined {
	if (typeof value !== 'string' || /[\\/]/u.test(value)) return undefined;
	const safe = value.normalize('NFC').replace(/[^\p{L}\p{N}_. ()-]/gu, '_').trim().replace(/^\.+/u, '').slice(0, 180).trim();
	return safe || undefined;
}

function photoAssociations(values: IDataObject[] | null): PostImageAssociation[] | null {
	if (values === null) return null;
	const images: PostImageAssociation[] = [];
	const seen = new Set<number>();
	for (const raw of values) {
		const kind = raw.attachable_type ?? raw.type;
		if (kind === 'Video' || kind === 'Document') continue;
		if (kind !== 'Photo') return null;
		const attachmentId = asId(raw.id);
		if (attachmentId === undefined || seen.has(attachmentId)) return null;
		seen.add(attachmentId);
		const asset = isRecord(raw.attachable) ? raw.attachable : undefined;
		const mediaId = asId(raw.attachable_id);
		const assetId = asId(asset?.id);
		if (mediaId !== undefined && assetId !== undefined && mediaId !== assetId) return null;
		const filename = fileName(raw.file_name) ?? fileName(asset?.file_name) ?? fileName(asset?.photo_file_name);
		images.push({
			ref: {
				attachment_id: attachmentId,
				...(mediaId === undefined && assetId === undefined ? {} : { media_id: mediaId ?? assetId }),
				...(filename === undefined ? {} : { file_name: filename }),
			},
			raw,
			asset,
		});
	}
	return images;
}

/** Resolve Custom Channel inheritance using the same flag as the web Builder. */
export function getPostImageAssociations(post: IDataObject): PostImageAssociations {
	const generalAttachments = attachments(post.attachments);
	const generalImages = photoAssociations(generalAttachments);
	const selected = Array.isArray(post.services) ? post.services.some((service) => service === 'custom_channel')
		: isRecord(post.services) && post.services.custom_channel === true;
	if (!selected) {
		return { mediaMode: 'unavailable', effectiveAttachments: null, effectiveImages: null, generalImages };
	}
	const flags = post.media_overrides;
	if (flags != null && !isRecord(flags)) {
		return { mediaMode: 'unavailable', effectiveAttachments: null, effectiveImages: null, generalImages };
	}
	if (!isRecord(flags) || !flags.custom_channel) {
		return { mediaMode: 'inherit', effectiveAttachments: generalAttachments, effectiveImages: generalImages, generalImages };
	}
	const variant = isRecord(post.overrides) ? post.overrides.custom_channel : undefined;
	const effectiveAttachments = isRecord(variant) ? attachments(variant.attachments) : null;
	return {
		mediaMode: 'custom',
		effectiveAttachments,
		effectiveImages: photoAssociations(effectiveAttachments),
		generalImages,
	};
}

function imageRefs(associations: PostImageAssociation[] | null, includeImageUrls: boolean): PostImageRef[] | null {
	if (associations === null) return null;
	return associations.map((association) => {
		const source = includeImageUrls ? getImageSource(association) : undefined;
		return source ? { ...association.ref, url: source.url } : association.ref;
	});
}

export function projectPostImages(post: IDataObject, includeImageUrls = false): PostImagesProjection {
	const { mediaMode, effectiveAttachments, effectiveImages, generalImages } = getPostImageAssociations(post);
	const general = imageRefs(generalImages, includeImageUrls);
	return {
		images: effectiveImages === generalImages ? general : imageRefs(effectiveImages, includeImageUrls),
		general_images: general,
		media_mode: mediaMode,
		...(effectiveAttachments === null ? { media_status: 'unavailable' } : {
			media_status: 'known',
			has_media: effectiveAttachments.length > 0,
			media_count: effectiveAttachments.length,
		}),
	};
}
