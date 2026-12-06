/**
 * Custom routes for Show-scoped YouTube sync.
 * Loaded before the core router (filename sorts first).
 */
export default {
  type: 'content-api',
  routes: [
    {
      method: 'GET',
      path: '/shows/catalogue',
      handler: 'show.catalogue',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'GET',
      path: '/shows/:documentId/episodes',
      handler: 'show.episodes',
      config: {
        policies: [],
        middlewares: [],
      },
    },
    {
      method: 'POST',
      path: '/shows/:documentId/sync',
      handler: 'show.sync',
      config: {
        policies: [],
        middlewares: [],
      },
    },
  ],
}
