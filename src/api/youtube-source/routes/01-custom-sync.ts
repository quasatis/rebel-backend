/**
 * Custom routes for YouTube source sync.
 * Loaded before the core router (filename sorts first).
 */
export default {
  type: 'content-api',
  routes: [
    {
      method: 'POST',
      path: '/youtube-sources/sync-all',
      handler: 'youtube-source.syncAll',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'POST',
      path: '/youtube-sources/collapse-duplicate-episodes',
      handler: 'youtube-source.collapseDuplicates',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'GET',
      path: '/youtube-sources/draft-episodes',
      handler: 'youtube-source.draftEpisodes',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'POST',
      path: '/youtube-sources/publish-live-episodes',
      handler: 'youtube-source.publishLiveEpisodes',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'POST',
      path: '/youtube-sources/:documentId/sync',
      handler: 'youtube-source.sync',
      config: {
        policies: [],
        middlewares: [],
      },
    },
  ],
};
