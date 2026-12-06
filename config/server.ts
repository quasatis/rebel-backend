export default ({ env }) => ({
  host: env('HOST', '0.0.0.0'),
  port: env.int('PORT', 1337),
  app: {
    keys: env.array('APP_KEYS'),
  },
  webhooks: {
    populateRelations: env.bool('WEBHOOKS_POPULATE_RELATIONS', false),
  },
  cron: {
    // Set CRON_ENABLED=false for one-off jobs (e.g. `strapi transfer`) to avoid lock contention.
    enabled: env.bool('CRON_ENABLED', true),
    tasks: {
      youtubeSyncScheduled: {
        task: async ({ strapi }) => {
          try {
            const youtubeSync = strapi.service('api::youtube-source.youtube-sync')
            if (youtubeSync?.syncAllEnabledSources) {
              await youtubeSync.syncAllEnabledSources()
            }
          } catch (error) {
            strapi.log.error(
              `YouTube scheduled sync failed: ${error instanceof Error ? error.message : String(error)}`,
            )
          }
        },
        options: {
          rule: env('YOUTUBE_SYNC_CRON', '0 * * * *'),
        },
      },
      scheduledPublish: {
        task: async ({ strapi }) => {
          try {
            const { publishDueDocumentsAll } = await import('../src/utils/scheduled-publish')
            await publishDueDocumentsAll(strapi)
          } catch (error) {
            strapi.log.error(
              `Scheduled publish run failed: ${error instanceof Error ? error.message : String(error)}`,
            )
          }
        },
        options: {
          rule: env('SCHEDULED_PUBLISH_CRON', '* * * * *'),
        },
      },
      scheduledNewsletterCampaigns: {
        task: async ({ strapi }) => {
          try {
            const { sendDueNewsletterCampaigns } = await import(
              '../src/utils/scheduled-newsletter-campaigns'
            )
            await sendDueNewsletterCampaigns(strapi)
          } catch (error) {
            strapi.log.error(
              `Scheduled newsletter campaigns failed: ${
                error instanceof Error ? error.message : String(error)
              }`,
            )
          }
        },
        options: {
          rule: env('SCHEDULED_NEWSLETTER_CRON', '* * * * *'),
        },
      },
    },
  },
})
