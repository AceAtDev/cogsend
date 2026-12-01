import { and, eq } from 'drizzle-orm';
import type { RequestHandler } from './$types';
import { first, parseJson } from '#lib/server/db/client.js';
import { draftMedia, drafts } from '#lib/server/db/schema.js';
import { fail, handleError } from '#lib/server/http.js';
import {
	assertSafeStorageKey,
	coverKey,
	jpegResponse,
	previewKey,
	PRIVATE_MEDIA_CACHE,
	serveMediaBytes,
	storedThumbnail,
	thumbCandidate,
	type ImageResizer,
	type StoredImageMeta
} from '#lib/server/media.js';
import { requireScope, requireUser } from '#lib/server/require.js';

export const GET: RequestHandler = async ({ params, locals, request, url }) => {
	try {
		const user = requireUser(locals.user);
		requireScope(locals, 'read');
		const key = assertSafeStorageKey(params.key);
		// One statement for the file and its owner: a calendar month asks for
		// dozens of these at once, each its own Worker request.
		const media = await first(
			locals.db
				.select({
					mime: draftMedia.mime,
					width: draftMedia.width,
					height: draftMedia.height,
					metaJson: draftMedia.metaJson
				})
				.from(draftMedia)
				.innerJoin(drafts, eq(drafts.id, draftMedia.draftId))
				.where(and(eq(draftMedia.storageKey, key), eq(drafts.userId, user.id)))
				.limit(1)
		);
		if (!media) return fail('Not found', 404);
		const isVideo = (media.mime || '').startsWith('video/');
		// A video's cover; the query value is its version, so a new cover is a
		// new URL and the immutable cache never shows the old one.
		if (url.searchParams.has('cover')) {
			const cover = await locals.media.get(coverKey(key));
			if (!cover) return fail('Not found', 404);
			return jpegResponse(cover, PRIVATE_MEDIA_CACHE);
		}
		const thumb = url.searchParams.get('thumb') === '1' && !isVideo;
		// Only a deployment that bound Cloudflare Images gets the 160px copy.
		// Skipping the attempt when the binding is absent avoids an extra
		// storage read on every thumbnail.
		const images = (locals.bindings as { IMAGES?: ImageResizer }).IMAGES ?? null;
		if (thumb && images && thumbCandidate(media.mime, media.width, media.height)) {
			const small = await storedThumbnail(locals.media, key, images);
			if (small) return jpegResponse(small, PRIVATE_MEDIA_CACHE);
		}
		// The composer's smaller copy, for showing an image, and the next best
		// thumbnail. One that was never made (an older upload, an API client)
		// falls through to the original; the meta says so without a storage read.
		const hasPreview = Boolean(parseJson<StoredImageMeta>(media.metaJson, {}).preview);
		if ((thumb || url.searchParams.has('preview')) && !isVideo && hasPreview) {
			const preview = await locals.media.get(previewKey(key));
			if (preview) return jpegResponse(preview, PRIVATE_MEDIA_CACHE);
		}
		return await serveMediaBytes(locals.media, key, request, {
			mime: media.mime,
			cacheControl: PRIVATE_MEDIA_CACHE
		});
	} catch (err) {
		return handleError(err);
	}
};
