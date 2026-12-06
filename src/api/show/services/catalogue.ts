import type { Core } from '@strapi/strapi'

type SqlMeta = {
  tableName?: string
  attributes?: Record<
    string,
    {
      columnName?: string
      joinTable?: {
        name?: string
        joinColumn?: { name?: string }
        inverseJoinColumn?: { name?: string }
      }
    }
  >
}

type SummaryRow = {
  show_document_id?: string
  episode_count?: number | string
  episode_id?: number | string | null
  episode_document_id?: string | null
  episode_slug?: string | null
  episode_title?: string | null
  preview_url?: string | null
  episode_published_at?: Date | string | null
  episode_number?: number | string | null
  media_id?: number | string | null
  media_document_id?: string | null
  provider?: string | null
  external_id?: string | null
  external_url?: string | null
  media_title?: string | null
  thumbnail_url?: string | null
  duration_seconds?: number | string | null
  raw_meta?: unknown
}

export type CatalogueEpisode = {
  id: number
  documentId: string
  title: string
  slug: string
  publishedAt: string | null
  episodeNumber: number | null
  previewUrl: string | null
  isActive: true
  mediaSource: {
    id: number
    documentId: string
    provider: string
    externalId: string
    externalUrl: string
    title: string | null
    thumbnailUrl: string | null
    durationSeconds: number | null
    rawMeta: Record<string, unknown> | null
  } | null
}

export type EpisodeSummary = {
  episodeCount: number
  latest: CatalogueEpisode | null
}

const CATALOGUE_LIMIT = 200

function ident(value: string | undefined, label: string): string {
  if (!value || !/^[A-Za-z0-9_]+$/.test(value)) {
    throw new Error(`Missing SQL identifier for ${label}`)
  }
  return `\`${value}\``
}

function column(meta: SqlMeta | undefined, attribute: string): string {
  const fromMeta = meta?.attributes?.[attribute]?.columnName
  const name = fromMeta || (attribute === 'id' ? 'id' : undefined)
  return ident(name, attribute)
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  if (value instanceof Date) return value.toISOString()
  const text = String(value).trim()
  return text || null
}

function asNumber(value: number | string | null | undefined): number | null {
  if (value == null || value === '') return null
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

function parseJson(value: unknown): Record<string, unknown> | null {
  if (!value) return null
  if (typeof Buffer !== 'undefined' && Buffer.isBuffer(value)) {
    return parseJson(value.toString('utf8'))
  }
  if (typeof value === 'string') {
    try {
      return parseJson(JSON.parse(value) as unknown)
    } catch {
      return null
    }
  }
  if (typeof value !== 'object' || Array.isArray(value) || value instanceof Date) return null
  return value as Record<string, unknown>
}

/**
 * Link-table names come from Strapi metadata, the same way episode duplicate
 * repair finds show_episodes ↔ shows ↔ media_sources.
 */
function episodeJoin(strapi: Core.Strapi) {
  const episodeMeta = strapi.db.metadata.get('api::show-episode.show-episode') as SqlMeta
  const showMeta = strapi.db.metadata.get('api::show.show') as SqlMeta
  const mediaMeta = strapi.db.metadata.get('api::media-source.media-source') as SqlMeta
  const showJoin = episodeMeta?.attributes?.show?.joinTable
  const mediaJoin = episodeMeta?.attributes?.mediaSource?.joinTable
  if (!episodeMeta?.tableName || !showMeta?.tableName || !mediaMeta?.tableName) {
    throw new Error('Show catalogue tables are not registered')
  }
  if (
    !showJoin?.name ||
    !showJoin.joinColumn?.name ||
    !showJoin.inverseJoinColumn?.name ||
    !mediaJoin?.name ||
    !mediaJoin.joinColumn?.name ||
    !mediaJoin.inverseJoinColumn?.name
  ) {
    throw new Error('Show catalogue relation tables are not registered')
  }

  return {
    episodes: ident(episodeMeta.tableName, 'episodes'),
    shows: ident(showMeta.tableName, 'shows'),
    media: ident(mediaMeta.tableName, 'media'),
    showLink: ident(showJoin.name, 'show link'),
    showEpisodeCol: ident(showJoin.joinColumn.name, 'show episode column'),
    showCol: ident(showJoin.inverseJoinColumn.name, 'show column'),
    mediaLink: ident(mediaJoin.name, 'media link'),
    mediaEpisodeCol: ident(mediaJoin.joinColumn.name, 'media episode column'),
    mediaCol: ident(mediaJoin.inverseJoinColumn.name, 'media column'),
    showId: column(showMeta, 'id'),
    showDocumentId: column(showMeta, 'documentId'),
    showPublishedAt: column(showMeta, 'publishedAt'),
    showIsActive: column(showMeta, 'isActive'),
    episodeId: column(episodeMeta, 'id'),
    episodeDocumentId: column(episodeMeta, 'documentId'),
    episodeSlug: column(episodeMeta, 'slug'),
    episodeTitle: column(episodeMeta, 'title'),
    episodePreview: column(episodeMeta, 'previewUrl'),
    episodePublishedAt: column(episodeMeta, 'publishedAt'),
    episodeNumber: column(episodeMeta, 'episodeNumber'),
    episodeIsActive: column(episodeMeta, 'isActive'),
    mediaId: column(mediaMeta, 'id'),
    mediaDocumentId: column(mediaMeta, 'documentId'),
    mediaProvider: column(mediaMeta, 'provider'),
    mediaExternalId: column(mediaMeta, 'externalId'),
    mediaExternalUrl: column(mediaMeta, 'externalUrl'),
    mediaTitle: column(mediaMeta, 'title'),
    mediaThumbnail: column(mediaMeta, 'thumbnailUrl'),
    mediaDuration: column(mediaMeta, 'durationSeconds'),
    mediaRaw: column(mediaMeta, 'rawMeta'),
  }
}

function latestEpisode(row: SummaryRow): CatalogueEpisode | null {
  const slug = String(row.episode_slug || '').trim()
  const documentId = String(row.episode_document_id || '').trim()
  if (!slug || !documentId) return null
  const mediaDocumentId = String(row.media_document_id || '').trim()
  return {
    id: asNumber(row.episode_id) || 0,
    documentId,
    title: String(row.episode_title || '').trim() || 'Episode',
    slug,
    publishedAt: iso(row.episode_published_at),
    episodeNumber: asNumber(row.episode_number),
    previewUrl: row.preview_url ? String(row.preview_url) : null,
    isActive: true,
    mediaSource: mediaDocumentId
      ? {
          id: asNumber(row.media_id) || 0,
          documentId: mediaDocumentId,
          provider: String(row.provider || ''),
          externalId: String(row.external_id || ''),
          externalUrl: String(row.external_url || ''),
          title: row.media_title ? String(row.media_title) : null,
          thumbnailUrl: row.thumbnail_url ? String(row.thumbnail_url) : null,
          durationSeconds: asNumber(row.duration_seconds),
          rawMeta: parseJson(row.raw_meta),
        }
      : null,
  }
}

export function summariesFromRows(rows: SummaryRow[]): Map<string, EpisodeSummary> {
  const summaries = new Map<string, EpisodeSummary>()
  for (const row of rows) {
    const showDocumentId = String(row.show_document_id || '').trim()
    if (!showDocumentId) continue
    summaries.set(showDocumentId, {
      episodeCount: Math.max(0, asNumber(row.episode_count) || 0),
      latest: latestEpisode(row),
    })
  }
  return summaries
}

async function loadEpisodeSummaries(strapi: Core.Strapi): Promise<Map<string, EpisodeSummary>> {
  const t = episodeJoin(strapi)
  const sql = `
    WITH published AS (
      SELECT
        sh.${t.showDocumentId} AS show_document_id,
        e.${t.episodeId} AS episode_id,
        e.${t.episodeDocumentId} AS episode_document_id,
        e.${t.episodeSlug} AS episode_slug,
        e.${t.episodeTitle} AS episode_title,
        e.${t.episodePreview} AS preview_url,
        e.${t.episodePublishedAt} AS episode_published_at,
        e.${t.episodeNumber} AS episode_number,
        m.${t.mediaId} AS media_id,
        m.${t.mediaDocumentId} AS media_document_id,
        m.${t.mediaProvider} AS provider,
        m.${t.mediaExternalId} AS external_id,
        m.${t.mediaExternalUrl} AS external_url,
        m.${t.mediaTitle} AS media_title,
        m.${t.mediaThumbnail} AS thumbnail_url,
        m.${t.mediaDuration} AS duration_seconds,
        m.${t.mediaRaw} AS raw_meta,
        COALESCE(NULLIF(m.${t.mediaExternalId}, ''), e.${t.episodeDocumentId}) AS episode_key
      FROM ${t.shows} sh
      INNER JOIN ${t.showLink} sl ON sl.${t.showCol} = sh.${t.showId}
      INNER JOIN ${t.episodes} e ON e.${t.episodeId} = sl.${t.showEpisodeCol}
      LEFT JOIN ${t.mediaLink} ml ON ml.${t.mediaEpisodeCol} = e.${t.episodeId}
      LEFT JOIN ${t.media} m ON m.${t.mediaId} = ml.${t.mediaCol}
      WHERE sh.${t.showPublishedAt} IS NOT NULL
        AND (sh.${t.showIsActive} IS NULL OR sh.${t.showIsActive} <> 0)
        AND e.${t.episodePublishedAt} IS NOT NULL
        AND (e.${t.episodeIsActive} IS NULL OR e.${t.episodeIsActive} <> 0)
    ),
    counts AS (
      SELECT show_document_id, COUNT(DISTINCT episode_key) AS episode_count
      FROM published
      GROUP BY show_document_id
    ),
    latest AS (
      SELECT
        published.*,
        ROW_NUMBER() OVER (
          PARTITION BY show_document_id
          ORDER BY episode_published_at DESC, episode_id DESC
        ) AS rn
      FROM published
    )
    SELECT
      counts.show_document_id,
      counts.episode_count,
      latest.episode_id,
      latest.episode_document_id,
      latest.episode_slug,
      latest.episode_title,
      latest.preview_url,
      latest.episode_published_at,
      latest.episode_number,
      latest.media_id,
      latest.media_document_id,
      latest.provider,
      latest.external_id,
      latest.external_url,
      latest.media_title,
      latest.thumbnail_url,
      latest.duration_seconds,
      latest.raw_meta
    FROM counts
    LEFT JOIN latest
      ON latest.show_document_id = counts.show_document_id
      AND latest.rn = 1
  `
  const result = await strapi.db.connection.raw(sql)
  const rows = (Array.isArray(result?.[0]) ? result[0] : result) as SummaryRow[]
  return summariesFromRows(rows || [])
}

export async function buildShowCatalogue(strapi: Core.Strapi) {
  const shows = await strapi.documents('api::show.show').findMany({
    status: 'published',
    filters: { isActive: { $ne: false } },
    populate: {
      coverImage: true,
      heroImage: true,
      logo: true,
      socialImage: true,
      category: true,
      youtubeSource: true,
    },
    sort: { sortOrder: 'asc', title: 'asc' },
    limit: CATALOGUE_LIMIT,
  })

  let summaries = new Map<string, EpisodeSummary>()
  try {
    summaries = await loadEpisodeSummaries(strapi)
  } catch (error) {
    strapi.log.error(
      `Show catalogue episode summary failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    )
  }

  return (shows || []).map((show) => {
    const summary = summaries.get(String(show.documentId || ''))
    return {
      ...show,
      episodeCount: summary?.episodeCount ?? 0,
      episodes: summary?.latest ? [summary.latest] : [],
    }
  })
}
