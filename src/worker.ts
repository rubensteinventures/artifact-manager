import { handle } from '@astrojs/cloudflare/handler';
import { loadNoIndex, runWithNoIndex, withAssetIndexing, withNoIndex } from './lib/robots.ts';

export default {
	async fetch(request, env, context) {
		// Static assets only serve GET/HEAD; skipping ASSETS.fetch for mutations avoids 405s and extra subrequests.
		const isAssetMethod = request.method === 'GET' || request.method === 'HEAD';
		const assetPromise =
			isAssetMethod && env.ASSETS
				? env.ASSETS.fetch(
						new Request(request.url, { method: request.method, headers: request.headers })
					)
				: Promise.resolve(null);
		const [noIndex, asset] = await Promise.all([loadNoIndex(env.DB), assetPromise]);
		if (asset && asset.status !== 404) {
			return withAssetIndexing(asset, noIndex);
		}
		const response = await runWithNoIndex(noIndex, () => handle(request, env, context));
		return noIndex ? withNoIndex(response) : response;
	},
} satisfies ExportedHandler<Env>;
