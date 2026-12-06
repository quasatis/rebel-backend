import { factories } from '@strapi/strapi'
import {
  YOUTUBE_QUOTA_USER_MESSAGE,
  isYoutubeQuotaExceededError,
} from '../../../utils/youtube-quota'
import { buildShowCatalogue } from '../services/catalogue'

export default factories.createCoreController('api::show.show', ({ strapi }) => ({
  async catalogue(ctx) {
    const data = await buildShowCatalogue(strapi)
    ctx.body = { data }
  },

  async episodes(ctx) {
    const { documentId } = ctx.params
    if (!documentId) {
      return ctx.badRequest('documentId is required')
    }
    const page = Math.max(1, Number(ctx.query.page) || 1)
    const requestedPageSize = Number(ctx.query.pageSize) || 10
    const pageSize = Math.min(50, Math.max(1, requestedPageSize))
    const filters = { show: { documentId } }
    const [rows, total] = await Promise.all([
      strapi.documents('api::show-episode.show-episode').findMany({
        filters,
        status: 'draft',
        sort: { episodeNumber: 'desc', publishedAt: 'desc' },
        start: (page - 1) * pageSize,
        limit: pageSize,
        populate: ['thumbnail', 'mediaSource'],
      }),
      strapi.documents('api::show-episode.show-episode').count({
        filters,
        status: 'draft',
      }),
    ])
    ctx.body = {
      data: rows,
      meta: {
        pagination: {
          page,
          pageSize,
          total,
          pageCount: Math.ceil(total / pageSize) || 0,
        },
      },
    }
  },

  async sync(ctx) {
    const { documentId } = ctx.params
    if (!documentId) {
      return ctx.badRequest('documentId is required')
    }
    try {
      const result = await strapi.service('api::youtube-source.youtube-sync').syncShow(documentId)
      ctx.body = { data: result }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown'
      strapi.log.error(`Manual Show sync failed: ${message}`)
      if (isYoutubeQuotaExceededError(error)) {
        return ctx.tooManyRequests(YOUTUBE_QUOTA_USER_MESSAGE)
      }
      if (
        message.includes('no YouTube source') ||
        message.includes('not found') ||
        message.includes('missing required identifiers')
      ) {
        return ctx.badRequest(message)
      }
      const named = error as { name?: string; status?: number }
      if (named.name === 'ValidationError' || named.status === 400) {
        return ctx.badRequest(message)
      }
      return ctx.internalServerError(message || 'Synchronization failed')
    }
  },
}))
