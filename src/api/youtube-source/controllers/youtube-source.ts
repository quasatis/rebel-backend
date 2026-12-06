import { factories } from '@strapi/strapi'
import {
  YOUTUBE_QUOTA_USER_MESSAGE,
  isYoutubeQuotaExceededError,
} from '../../../utils/youtube-quota'

export default factories.createCoreController('api::youtube-source.youtube-source', ({ strapi }) => ({
  async sync(ctx) {
    const { documentId } = ctx.params
    if (!documentId) {
      return ctx.badRequest('documentId is required')
    }
    try {
      const result = await strapi.service('api::youtube-source.youtube-sync').syncSource(documentId, {
        reason: 'manual',
      })
      ctx.body = { data: result }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown'
      strapi.log.error(`Manual YouTube sync failed: ${message}`)
      if (isYoutubeQuotaExceededError(error)) {
        return ctx.tooManyRequests(YOUTUBE_QUOTA_USER_MESSAGE)
      }
      if (
        /rejected|empty|not found|missing required|Invalid Value|YouTube API error 400/i.test(
          message,
        )
      ) {
        return ctx.badRequest(message)
      }
      return ctx.internalServerError('Synchronization failed')
    }
  },

  async draftEpisodes(ctx) {
    const rawLimit = ctx.query?.limit
    const limit = Math.min(
      20,
      Math.max(1, Number(Array.isArray(rawLimit) ? rawLimit[0] : rawLimit) || 8),
    )
    try {
      const result = await strapi
        .service('api::youtube-source.youtube-sync')
        .listDraftEpisodes({ limit })
      ctx.body = { data: result }
    } catch (error) {
      strapi.log.error(
        `Draft episode list failed: ${error instanceof Error ? error.message : 'unknown'}`,
      )
      return ctx.internalServerError('Could not load draft episodes')
    }
  },

  async publishLiveEpisodes(ctx) {
    const maxPublish = Math.min(
      500_000,
      Math.max(50, Number(ctx.request.body?.maxPublish) || 25_000),
    )
    const dryRun = Boolean(ctx.request.body?.dryRun)
    try {
      const result = await strapi
        .service('api::youtube-source.youtube-sync')
        .publishAllDraftEpisodes({ maxPublish, dryRun, requireLiveShow: true })
      ctx.body = {
        data: {
          ...result,
          // #region agent log
          fixVersion: 'sql-true-drafts-v1',
          // #endregion
        },
      }
    } catch (error) {
      strapi.log.error(
        `Publish live episodes failed: ${error instanceof Error ? error.message : 'unknown'}`,
      )
      return ctx.internalServerError('Episode publish failed')
    }
  },

  async collapseDuplicates(ctx) {
    const maxDeletes = Math.min(25_000, Math.max(100, Number(ctx.request.body?.maxDeletes) || 5000))
    try {
      const result = await strapi
        .service('api::youtube-source.youtube-sync')
        .collapseAllDuplicateEpisodes({ maxDeletes })
      ctx.body = { data: result }
    } catch (error) {
      strapi.log.error(
        `Duplicate episode collapse failed: ${error instanceof Error ? error.message : 'unknown'}`,
      )
      return ctx.internalServerError('Duplicate episode repair failed')
    }
  },

  async syncAll(ctx) {
    const started = Date.now()
    try {
      const results = await strapi.service('api::youtube-source.youtube-sync').syncAllEnabledSources({
        reason: 'manual',
      })
      const failed = results.filter((row: { error?: boolean }) => row.error).length
      const synced = results.length - failed
      strapi.log.info(
        `YouTube sync-all finished in ${Date.now() - started}ms: synced=${synced} failed=${failed} total=${results.length}`,
      )
      ctx.body = {
        data: {
          synced,
          failed,
          total: results.length,
          results,
          durationMs: Date.now() - started,
        },
      }
    } catch (error) {
      strapi.log.error(
        `Manual YouTube sync-all failed after ${Date.now() - started}ms: ${
          error instanceof Error ? error.message : 'unknown'
        }`,
      )
      return ctx.internalServerError('Synchronization failed')
    }
  },
}))
