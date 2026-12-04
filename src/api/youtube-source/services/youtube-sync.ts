import {
  isYoutubeChannelId,
  normalizeYoutubeChannelId,
  normalizeYoutubePlaylistId,
  normalizeYoutubeUsername,
  normalizeYoutubeVideoId,
} from '../../../utils/youtube-ids'
import { setDocumentPublishedAt } from '../../../utils/publish-date'
import {
  YOUTUBE_QUOTA_USER_MESSAGE,
  isYoutubeQuotaCircuitOpen,
  isYoutubeQuotaExceededError,
} from '../../../utils/youtube-quota'
import { appendFileSync } from 'node:fs'
import { isExcludedYoutubeVideoTitle, type YoutubeListItem } from './youtube'

type SyncReason = 'schedule' | 'manual'

function debugSyncLog(
  hypothesisId: string,
  location: string,
  message: string,
  data: Record<string, unknown>,
) {
  // #region agent log
  try {
    appendFileSync(
      'C:/rebelafrique/debug-6d3ffd.log',
      `${JSON.stringify({ sessionId: '6d3ffd', hypothesisId, location, message, data, timestamp: Date.now(), runId: 'post-fix' })}\n`,
    )
  } catch {
    // Local debug session only.
  }
  // #endregion
}

function formatSyncFailure(error: unknown): string {
  if (isYoutubeQuotaExceededError(error)) return YOUTUBE_QUOTA_USER_MESSAGE
  const raw = error instanceof Error ? error.message : 'sync failed'
  if (/fetch failed/i.test(raw) || /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|network/i.test(raw)) {
    return 'Could not reach YouTube API (network/DNS). Check YOUTUBE_API_KEY and outbound access from Strapi.'
  }
  return raw
}

function skipScheduledSyncReason(source: {
  syncFrequency?: string | null
  lastSyncedAt?: string | Date | null
  lastSyncStatus?: string | null
}): string | null {
  const freq = String(source.syncFrequency || 'hourly')
  if (freq === 'manual') return 'frequency-manual'
  const last = source.lastSyncedAt ? new Date(source.lastSyncedAt).getTime() : 0
  const ok = String(source.lastSyncStatus || '').startsWith('ok')
  if (!last || !ok) return null
  const age = Date.now() - last
  if (freq === 'daily' && age < 20 * 60 * 60 * 1000) return 'frequency-daily'
  if (freq === 'weekly' && age < 6.5 * 24 * 60 * 60 * 1000) return 'frequency-weekly'
  return null
}

function isQuotaPausedStatus(status: string): boolean {
  if (status === 'paused:quota' || status.startsWith('paused:quota')) return true
  return status.toLowerCase().startsWith('error') && /quota|exceeded your/i.test(status)
}

function wantsFullCatalogue(
  source: { videosImported?: number | null; lastSyncStatus?: string | null },
  reason: SyncReason,
): boolean {
  if (reason === 'manual') return true
  if (!Number(source.videosImported || 0)) return true
  const status = String(source.lastSyncStatus || '')
  // A quota pause stays on the public feed until the daily circuit closes
  // (midnight Pacific). `ok` / `ok:rss` already skip a full catalogue.
  if (isQuotaPausedStatus(status)) return !isYoutubeQuotaCircuitOpen()
  return !status.startsWith('ok')
}

async function enrichMissingVideoDetails(
  strapi: any,
  youtube: { enrichVideoDetails: (items: YoutubeListItem[]) => Promise<YoutubeListItem[]> },
  items: YoutubeListItem[],
): Promise<YoutubeListItem[]> {
  if (!items.length) return items
  const ids = items.map((item) => item.id)
  const existing = await strapi.db.query('api::synced-video.synced-video').findMany({
    where: { youtubeVideoId: { $in: ids } },
    select: ['youtubeVideoId', 'durationSeconds'],
    limit: ids.length,
  })
  type KnownRow = { youtubeVideoId?: string; durationSeconds?: number | null }
  const known = new Map<string, KnownRow>(
    (existing || []).map((row: KnownRow) => [String(row.youtubeVideoId || ''), row] as const),
  )
  const need = items.filter((item) => {
    const row = known.get(item.id)
    return !row || row.durationSeconds == null
  })
  if (!need.length) return items
  try {
    const enriched = await youtube.enrichVideoDetails(need)
    const byId = new Map(enriched.map((item) => [item.id, item]))
    return items.map((item) => byId.get(item.id) || item)
  } catch (error) {
    if (isYoutubeQuotaExceededError(error)) return items
    throw error
  }
}

function slugify(input: string): string {
  const base = input
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
  return base || 'episode'
}

function clipText(value: unknown, max: number): string {
  const text = String(value ?? '')
  if (text.length <= max) return text
  return text.slice(0, max)
}

/** Owner-row ids whose relation points at one of `targetIds` (Strapi 5 link table). */
async function ownerIdsForRelation(
  strapi: any,
  uid: string,
  attribute: string,
  targetIds: number[],
): Promise<number[]> {
  if (!targetIds.length) return []
  const attr = strapi.db.metadata.get(uid)?.attributes?.[attribute]
  const join = attr?.joinTable
  if (!join?.name || !join.joinColumn?.name || !join.inverseJoinColumn?.name) return []
  let rows: Array<Record<string, unknown>> = []
  try {
    rows = await strapi.db
      .connection(join.name)
      .whereIn(join.inverseJoinColumn.name, targetIds)
      .select(join.joinColumn.name)
  } catch (error) {
    strapi.log.warn(
      `Relation lookup ${uid}.${attribute} failed: ${
        error instanceof Error ? error.message : 'unknown'
      }`,
    )
    return []
  }
  return [
    ...new Set<number>(
      (rows || [])
        .map((row: Record<string, unknown>) => Number(row[join.joinColumn.name]))
        .filter((id: number) => Number.isInteger(id) && id > 0),
    ),
  ]
}

async function sourceRowIds(
  strapi: any,
  source: { id?: number; documentId: string },
): Promise<number[]> {
  const sourceRows: Array<{ id?: number }> = await strapi.db
    .query('api::youtube-source.youtube-source')
    .findMany({
      where: { documentId: source.documentId },
      select: ['id'],
      limit: 10,
    })
  const ids = (sourceRows || [])
    .map((row) => row.id)
    .filter((id): id is number => typeof id === 'number')
  if (typeof source.id === 'number' && !ids.includes(source.id)) ids.push(source.id)
  return ids
}

/**
 * Shows that point at this source. The document-service relation filter misses
 * newly linked shows, so the link table is the source of truth.
 */
async function findShowsLinkedToSource(
  strapi: any,
  source: { id?: number; documentId: string },
): Promise<Array<{ id: number; documentId: string }>> {
  const seen = new Map<string, { id: number; documentId: string }>()
  const add = (row: { id?: number; documentId?: string } | null | undefined) => {
    if (!row?.documentId || seen.has(row.documentId)) return
    seen.set(row.documentId, { id: Number(row.id) || 0, documentId: row.documentId })
  }

  try {
    const ids = await sourceRowIds(strapi, source)
    const showIds = await ownerIdsForRelation(strapi, 'api::show.show', 'youtubeSource', ids)
    if (showIds.length) {
      const shows: Array<{ id?: number; documentId?: string }> = await strapi.db
        .query('api::show.show')
        .findMany({
          where: { id: { $in: showIds } },
          select: ['id', 'documentId'],
          limit: 100,
        })
      for (const row of shows || []) add(row)
    }
  } catch (error) {
    strapi.log.warn(
      `Show link lookup for YouTube source ${source.documentId} failed: ${
        error instanceof Error ? error.message : 'unknown'
      }`,
    )
  }

  if (!seen.size) {
    for (const status of ['draft', 'published'] as const) {
      try {
        const rows = await strapi.documents('api::show.show').findMany({
          filters: { youtubeSource: { documentId: { $eq: source.documentId } } },
          status,
          limit: 100,
        })
        for (const row of rows || []) add(row)
      } catch (error) {
        strapi.log.warn(
          `Show lookup by YouTube source ${source.documentId} (${status}) failed: ${
            error instanceof Error ? error.message : 'unknown'
          }`,
        )
      }
    }
  }

  return [...seen.values()]
}

async function loadSyncedVideosForSource(
  strapi: any,
  source: { id: number; documentId: string },
) {
  const sourceIds = await sourceRowIds(strapi, source)
  let videos: Array<{
    title?: string
    description?: string
    publishedAt?: string | null
    durationSeconds?: number | null
    youtubeVideoId?: string
    mediaSource?: { id?: number; externalId?: string } | number | null
  }> = []
  let videoIds: number[] = []
  try {
    videoIds = await ownerIdsForRelation(
      strapi,
      'api::synced-video.synced-video',
      'youtubeSource',
      sourceIds,
    )
  } catch (error) {
    strapi.log.warn(
      `Synced-video lookup for ${source.documentId} failed: ${
        error instanceof Error ? error.message : 'unknown'
      }`,
    )
  }
  if (videoIds.length) {
    videos = await strapi.db.query('api::synced-video.synced-video').findMany({
      where: { id: { $in: videoIds } },
      populate: { mediaSource: true },
      limit: 5000,
    })
  }
  if (!videos.length) {
    videos = await strapi.db.query('api::synced-video.synced-video').findMany({
      where: { youtubeSource: source.id },
      populate: { mediaSource: true },
      limit: 5000,
    })
  }
  return videos
}

type EpisodeRef = {
  id: number
  documentId: string
  mediaId: number | null
  externalId: string
}

type EpisodeHit = { id: number; documentId: string }

async function listShowEpisodeRefs(strapi: any, showDocumentId: string): Promise<EpisodeRef[]> {
  const showRows: Array<{ id?: number }> = await strapi.db.query('api::show.show').findMany({
    where: { documentId: showDocumentId },
    select: ['id'],
    limit: 10,
  })
  const showIds = (showRows || [])
    .map((row) => row.id)
    .filter((id): id is number => typeof id === 'number')
  const episodeIds = await ownerIdsForRelation(
    strapi,
    'api::show-episode.show-episode',
    'show',
    showIds,
  )
  if (!episodeIds.length) return []

  const episodeMeta = strapi.db.metadata.get('api::show-episode.show-episode')
  const mediaMeta = strapi.db.metadata.get('api::media-source.media-source')
  const mediaJoin = episodeMeta?.attributes?.mediaSource?.joinTable
  const knex = strapi.db.connection
  const refs: EpisodeRef[] = []
  const chunkSize = 1000

  for (let offset = 0; offset < episodeIds.length; offset += chunkSize) {
    const chunk = episodeIds.slice(offset, offset + chunkSize)
    if (
      episodeMeta?.tableName &&
      mediaMeta?.tableName &&
      mediaJoin?.name &&
      mediaJoin.joinColumn?.name &&
      mediaJoin.inverseJoinColumn?.name
    ) {
      const rows = await knex(`${episodeMeta.tableName} as se`)
        .leftJoin(
          `${mediaJoin.name} as ml`,
          `ml.${mediaJoin.joinColumn.name}`,
          'se.id',
        )
        .leftJoin(
          `${mediaMeta.tableName} as ms`,
          'ms.id',
          `ml.${mediaJoin.inverseJoinColumn.name}`,
        )
        .whereIn('se.id', chunk)
        .select(
          'se.id as id',
          'se.document_id as documentId',
          'ms.id as mediaId',
          'ms.external_id as externalId',
        )
      for (const row of rows || []) {
        const documentId = String(row.documentId || row.document_id || '').trim()
        if (!documentId) continue
        refs.push({
          id: Number(row.id),
          documentId,
          mediaId: row.mediaId == null ? null : Number(row.mediaId),
          externalId: String(row.externalId || row.external_id || '').trim(),
        })
      }
      continue
    }

    const existing = await strapi.db.query('api::show-episode.show-episode').findMany({
      where: { id: { $in: chunk } },
      select: ['id', 'documentId'],
      populate: { mediaSource: true },
      limit: chunk.length,
    })
    for (const episode of existing || []) {
      const media = episode?.mediaSource
      const mediaObj = media && typeof media === 'object' ? media : null
      const documentId = String(episode?.documentId || '').trim()
      if (!documentId) continue
      refs.push({
        id: Number(episode.id),
        documentId,
        mediaId:
          typeof media === 'number'
            ? media
            : mediaObj?.id != null
              ? Number(mediaObj.id)
              : null,
        externalId: String(mediaObj?.externalId || '').trim(),
      })
    }
  }

  return refs
}

/** One episode document per YouTube id. The lowest row id is the original import. */
function episodeIndexFromRefs(refs: EpisodeRef[]): Map<string, EpisodeHit> {
  const index = new Map<string, EpisodeHit>()
  const ordered = [...refs].sort((a, b) => a.id - b.id)
  for (const ref of ordered) {
    const hit = { id: ref.id, documentId: ref.documentId }
    if (ref.mediaId != null && !index.has(`id:${ref.mediaId}`)) {
      index.set(`id:${ref.mediaId}`, hit)
    }
    if (ref.externalId && !index.has(`ext:${ref.externalId}`)) {
      index.set(`ext:${ref.externalId}`, hit)
    }
  }
  return index
}

async function deleteEpisodeDocuments(strapi: any, documentIds: string[]): Promise<number> {
  if (!documentIds.length) return 0
  const meta = strapi.db.metadata.get('api::show-episode.show-episode')
  const knex = strapi.db.connection
  let removed = 0
  const chunkSize = 200

  for (let offset = 0; offset < documentIds.length; offset += chunkSize) {
    const chunk = documentIds.slice(offset, offset + chunkSize)
    const rows = await knex(meta.tableName).whereIn('document_id', chunk).select('id')
    const ids = (rows || [])
      .map((row: { id?: number }) => Number(row.id))
      .filter((id: number) => Number.isInteger(id) && id > 0)
    if (!ids.length) continue

    for (const attribute of Object.values(meta.attributes || {}) as Array<{
      joinTable?: { name?: string; joinColumn?: { name?: string } }
    }>) {
      const join = attribute?.joinTable
      if (!join?.name || !join.joinColumn?.name) continue
      try {
        await knex(join.name).whereIn(join.joinColumn.name, ids).del()
      } catch (error) {
        strapi.log.warn(
          `Could not clear ${join.name} while collapsing episodes: ${
            error instanceof Error ? error.message : 'unknown'
          }`,
        )
      }
    }

    try {
      await knex('files_related_mph')
        .whereIn('related_id', ids)
        .where({ related_type: 'api::show-episode.show-episode' })
        .del()
    } catch {
      // Morph table is not present on every database.
    }

    removed += Number(await knex(meta.tableName).whereIn('id', ids).del()) || 0
  }

  return removed
}

/**
 * Sync used to treat only the first 5,000 episodes as "already imported".
 * Every later run created another copy of the same YouTube video.
 * Keep the oldest document per external id and remove the copies.
 */
async function collapseDuplicateEpisodes(strapi: any, showDocumentId: string): Promise<number> {
  const refs = await listShowEpisodeRefs(strapi, showDocumentId)
  const keepByExternal = new Map<string, string>()
  const drop = new Set<string>()
  const ordered = [...refs].sort((a, b) => a.id - b.id)
  for (const ref of ordered) {
    if (!ref.externalId || !ref.documentId) continue
    const kept = keepByExternal.get(ref.externalId)
    if (!kept) {
      keepByExternal.set(ref.externalId, ref.documentId)
      continue
    }
    if (kept !== ref.documentId) drop.add(ref.documentId)
  }
  for (const documentId of keepByExternal.values()) drop.delete(documentId)
  if (!drop.size) {
    debugSyncLog('H5', 'youtube-sync.ts:collapseDuplicateEpisodes', 'No duplicate episodes', {
      showDocumentId,
      scanned: refs.length,
    })
    return 0
  }

  const removed = await deleteEpisodeDocuments(strapi, [...drop])
  strapi.log.info(
    `Collapsed ${removed} duplicate episode row(s) on show ${showDocumentId} (${refs.length} scanned, ${keepByExternal.size} videos kept)`,
  )
  debugSyncLog('H5', 'youtube-sync.ts:collapseDuplicateEpisodes', 'Collapsed duplicate episodes', {
    showDocumentId,
    scanned: refs.length,
    videosKept: keepByExternal.size,
    documentsDropped: drop.size,
    rowsRemoved: removed,
  })
  return removed
}

async function episodeIndexForShow(strapi: any, showDocumentId: string) {
  const refs = await listShowEpisodeRefs(strapi, showDocumentId)
  return episodeIndexFromRefs(refs)
}

function durationOrNull(value: unknown): number | null {
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return Math.max(0, Math.round(n))
}

/**
 * Draft shows have no published row. Creating a published episode then fails
 * the whole sync with a 500. Write the draft the catalogue reads, and publish
 * when the show itself is live.
 */
async function createShowEpisode(
  strapi: any,
  input: {
    title: string
    description: string
    durationSeconds?: number | null
    slug: string
    showDocumentId: string
    mediaSourceId: number
    publishedAt?: string | null
  },
) {
  const data = {
    title: clipText(input.title, 100) || 'Episode',
    description: clipText(input.description, 2000),
    durationSeconds: durationOrNull(input.durationSeconds),
    isActive: true,
    slug: input.slug,
    show: input.showDocumentId,
    mediaSource: input.mediaSourceId,
  }
  const publishedShow = await strapi.db.query('api::show.show').findOne({
    where: { documentId: input.showDocumentId, publishedAt: { $notNull: true } },
    select: ['id'],
  })
  let created: { documentId?: string } | null = null
  if (publishedShow) {
    try {
      created = await strapi.documents('api::show-episode.show-episode').create({
        data,
        status: 'published',
      })
    } catch (error) {
      strapi.log.warn(
        `Published episode create failed for show ${input.showDocumentId}; saving a draft: ${
          error instanceof Error ? error.message : 'unknown'
        }`,
      )
    }
  }
  if (!created?.documentId) {
    created = await strapi.documents('api::show-episode.show-episode').create({
      data,
      status: 'draft',
    })
  }
  if (input.publishedAt && created?.documentId && publishedShow) {
    await setDocumentPublishedAt(
      strapi,
      'api::show-episode.show-episode',
      created.documentId,
      input.publishedAt,
    )
  }
  return created
}

async function nextEpisodeSlug(strapi: any, title: string, used: Set<string>) {
  const base = slugify(title)
  let candidate = base
  let i = 2
  while (used.has(candidate)) {
    candidate = `${base}-${i}`
    i += 1
  }
  const unique = await uniqueEpisodeSlug(strapi, candidate)
  used.add(unique)
  return unique
}

/**
 * Videos can be imported before a show is linked, and later RSS syncs skip
 * videos that already exist. Create the missing episodes from the full catalogue.
 */
async function ensureEpisodesForSyncedVideos(
  strapi: any,
  source: { id: number; documentId: string },
) {
  const shows = await findShowsLinkedToSource(strapi, source)
  if (!shows.length) {
    strapi.log.warn(
      `No show is linked to YouTube source ${source.documentId}; imported videos were not turned into episodes`,
    )
    return { episodesCreated: 0, episodesUpdated: 0, episodesNumbered: 0 }
  }

  const videos = await loadSyncedVideosForSource(strapi, source)
  if (!videos.length) {
    return { episodesCreated: 0, episodesUpdated: 0, episodesNumbered: 0 }
  }

  const usedSlugs = new Set<string>()
  let episodesCreated = 0
  let episodesNumbered = 0

  for (const show of shows) {
    try {
      await collapseDuplicateEpisodes(strapi, show.documentId)
    } catch (error) {
      strapi.log.error(
        `Duplicate episode cleanup failed for show ${show.documentId}: ${
          error instanceof Error ? error.message : 'unknown'
        }`,
      )
    }
    const linked = await episodeIndexForShow(strapi, show.documentId)

    for (const video of videos) {
      const media = video.mediaSource
      const mediaId = typeof media === 'number' ? media : media?.id
      const externalId = String(
        (typeof media === 'object' && media?.externalId) || video.youtubeVideoId || '',
      ).trim()
      if (!mediaId || !externalId) continue
      if (linked.has(`id:${mediaId}`) || linked.has(`ext:${externalId}`)) continue

      const title = clipText(video.title, 100) || 'Episode'
      try {
        const slug = await nextEpisodeSlug(strapi, title, usedSlugs)
        const created = await createShowEpisode(strapi, {
          title,
          description: clipText(video.description, 2000),
          durationSeconds: video.durationSeconds ?? null,
          slug,
          showDocumentId: show.documentId,
          mediaSourceId: mediaId,
          publishedAt: video.publishedAt,
        })
        if (created?.documentId) {
          const hit = { id: 0, documentId: created.documentId }
          linked.set(`id:${mediaId}`, hit)
          linked.set(`ext:${externalId}`, hit)
          episodesCreated += 1
        }
      } catch (error) {
        strapi.log.error(
          `Could not create episode for ${externalId} on show ${show.documentId}: ${
            error instanceof Error ? error.message : 'unknown'
          }`,
        )
      }
    }

    try {
      episodesNumbered += await assignMissingEpisodeNumbers(strapi, show)
    } catch (error) {
      strapi.log.error(
        `Episode numbering failed for show ${show.documentId}: ${
          error instanceof Error ? error.message : 'unknown'
        }`,
      )
    }
  }

  if (episodesCreated) {
    strapi.log.info(
      `Created ${episodesCreated} missing episodes for YouTube source ${source.documentId}`,
    )
  }

  return { episodesCreated, episodesUpdated: 0, episodesNumbered }
}

async function updateEpisodeVersions(
  strapi: any,
  documentId: string,
  data: Record<string, unknown>,
) {
  const rows: Array<{ id: number }> = await strapi.db.query('api::show-episode.show-episode').findMany({
    where: { documentId },
    select: ['id'],
  })
  for (const row of rows || []) {
    await strapi.db.query('api::show-episode.show-episode').update({
      where: { id: row.id },
      data,
    })
  }
}

async function uniqueEpisodeSlug(strapi: any, base: string, excludeDocumentId?: string) {
  let candidate = base
  let i = 2
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const existing = await strapi.documents('api::show-episode.show-episode').findMany({
      filters: { slug: candidate },
      limit: 1,
    })
    const hit = existing?.[0]
    if (!hit || (excludeDocumentId && hit.documentId === excludeDocumentId)) {
      return candidate
    }
    candidate = `${base}-${i}`
    i += 1
  }
}

/**
 * Prefer YouTube release date (mediaSource.rawMeta.publishedAt), then CMS publishedAt.
 * Channel sync stamps episode.publishedAt to "now", so CMS dates alone are unreliable.
 */
function episodeReleaseMs(ep: {
  publishedAt?: string | Date | null
  createdAt?: string | Date | null
  mediaSource?:
    | number
    | {
        id?: number
        rawMeta?: { publishedAt?: unknown } | null
      }
    | null
}): number {
  const raw =
    ep.mediaSource && typeof ep.mediaSource === 'object'
      ? ep.mediaSource.rawMeta?.publishedAt
      : null
  const fromSource = typeof raw === 'string' ? raw.trim() : ''
  if (fromSource) {
    const ms = new Date(fromSource).getTime()
    if (Number.isFinite(ms)) return ms
  }
  const publishedRaw = ep.publishedAt || ep.createdAt
  const publishedAtMs = publishedRaw ? new Date(publishedRaw).getTime() : Number.POSITIVE_INFINITY
  return Number.isFinite(publishedAtMs) ? publishedAtMs : Number.POSITIVE_INFINITY
}

/**
 * Number episodes for a show by YouTube release date (oldest = EP 1, newest = highest).
 * Overwrites existing values so prior playlist-position / sync-stamp mistakes get repaired.
 */
async function assignMissingEpisodeNumbers(
  strapi: any,
  show: { id?: number; documentId?: string },
): Promise<number> {
  const showDocumentId = show?.documentId
  if (!showDocumentId) return 0

  const showRows: Array<{ id?: number }> = await strapi.db.query('api::show.show').findMany({
    where: { documentId: showDocumentId },
    select: ['id'],
    limit: 10,
  })
  const showIds = (showRows || [])
    .map((row) => row.id)
    .filter((id): id is number => typeof id === 'number')
  const episodeIds = await ownerIdsForRelation(
    strapi,
    'api::show-episode.show-episode',
    'show',
    showIds,
  )
  if (episodeIds.length > 4000) {
    strapi.log.warn(
      `Skipping episode numbering for show ${showDocumentId}; ${episodeIds.length} rows still look duplicated`,
    )
    debugSyncLog('H5', 'youtube-sync.ts:assignMissingEpisodeNumbers', 'Skipped numbering oversized catalogue', {
      showDocumentId,
      episodeRows: episodeIds.length,
    })
    return 0
  }

  const episodes = await strapi.documents('api::show-episode.show-episode').findMany({
    filters: { show: { documentId: showDocumentId } },
    status: 'draft',
    populate: ['mediaSource'],
    limit: 5000,
  })

  if (!episodes?.length) return 0

  type Sortable = {
    id: number
    documentId?: string
    episodeNumber: number | null
    publishedAtMs: number
    youtubePublishedAt: string | null
  }

  const sortable: Sortable[] = (episodes as Array<{
    id: number
    documentId?: string
    episodeNumber?: number | null
    publishedAt?: string | Date | null
    createdAt?: string | Date | null
    mediaSource?: {
      id?: number
      rawMeta?: { publishedAt?: unknown } | null
    } | null
  }>).map((ep) => {
    const raw =
      ep.mediaSource && typeof ep.mediaSource === 'object'
        ? ep.mediaSource.rawMeta?.publishedAt
        : null
    const youtubePublishedAt = typeof raw === 'string' && raw.trim() ? raw.trim() : null
    return {
      id: ep.id,
      documentId: ep.documentId,
      episodeNumber:
        typeof ep.episodeNumber === 'number' && Number.isFinite(ep.episodeNumber)
          ? ep.episodeNumber
          : null,
      publishedAtMs: episodeReleaseMs(ep),
      youtubePublishedAt,
    }
  })

  sortable.sort((a, b) => {
    if (a.publishedAtMs !== b.publishedAtMs) return a.publishedAtMs - b.publishedAtMs
    return a.id - b.id
  })

  let assigned = 0
  for (let i = 0; i < sortable.length; i += 1) {
    const next = i + 1
    const row = sortable[i]
    if (row.episodeNumber === next) continue
    if (row.documentId) {
      await updateEpisodeVersions(strapi, row.documentId, { episodeNumber: next })
    } else {
      await strapi.db.query('api::show-episode.show-episode').update({
        where: { id: row.id },
        data: { episodeNumber: next },
      })
    }
    assigned += 1
  }

  // Repair sync-stamped CMS publishedAt so API sorts match YouTube chronology.
  for (const row of sortable) {
    if (!row.youtubePublishedAt || !row.documentId) continue
    const ep = (episodes as Array<{ id: number; publishedAt?: string | Date | null; createdAt?: string | Date | null }>).find(
      (e) => e.id === row.id,
    )
    if (!ep) continue
    const cmsMs = ep.publishedAt ? new Date(ep.publishedAt).getTime() : NaN
    const createdMs = ep.createdAt ? new Date(ep.createdAt).getTime() : NaN
    const youtubeMs = row.publishedAtMs
    const looksLikeSyncStamp =
      Number.isFinite(cmsMs) &&
      Number.isFinite(createdMs) &&
      Math.abs(cmsMs - createdMs) < 5000
    const driftedFromYoutube =
      Number.isFinite(cmsMs) && Number.isFinite(youtubeMs) && Math.abs(cmsMs - youtubeMs) > 60_000
    if (looksLikeSyncStamp || driftedFromYoutube) {
      await setDocumentPublishedAt(
        strapi,
        'api::show-episode.show-episode',
        row.documentId,
        row.youtubePublishedAt,
      )
    }
  }

  return assigned
}

async function backfillMissingEpisodeNumbers(strapi: any): Promise<number> {
  const shows = await strapi.documents('api::show.show').findMany({
    status: 'draft',
    limit: 200,
  })
  let totalAssigned = 0
  for (const show of shows || []) {
    if (!show?.documentId) continue
    totalAssigned += await assignMissingEpisodeNumbers(strapi, show)
  }
  return totalAssigned
}

/**
 * For playlist sources: drop synced-videos that are no longer in the playlist,
 * and deactivate linked show episodes that aren't in the current item set.
 */
async function pruneSourceToSyncedItems(
  strapi: any,
  source: { id: number; documentId: string },
  keepItems: Array<{ youtubeVideoId: string; mediaSourceId: number }>,
): Promise<number> {
  const keepVideoIds = new Set(keepItems.map((item) => item.youtubeVideoId).filter(Boolean))
  const keepMediaIds = new Set(
    keepItems.map((item) => item.mediaSourceId).filter((id) => typeof id === 'number'),
  )

  const linked = await strapi.db.query('api::synced-video.synced-video').findMany({
    where: { youtubeSource: source.id },
    limit: 5000,
  })

  let pruned = 0
  for (const row of linked || []) {
    const videoId = String(row.youtubeVideoId || '')
    if (videoId && keepVideoIds.has(videoId)) continue
    await strapi.db.query('api::synced-video.synced-video').delete({
      where: { id: row.id },
    })
    pruned += 1
  }

  const shows = await findShowsLinkedToSource(strapi, source)

  for (const show of shows || []) {
    const episodes = await strapi.documents('api::show-episode.show-episode').findMany({
      filters: { show: { documentId: show.documentId } },
      status: 'draft',
      populate: ['mediaSource'],
      limit: 5000,
    })
    for (const ep of episodes || []) {
      const mediaId =
        typeof ep.mediaSource === 'number'
          ? ep.mediaSource
          : ep.mediaSource && typeof ep.mediaSource === 'object'
            ? ep.mediaSource.id
            : null
      if (typeof mediaId !== 'number') continue
      const shouldBeActive = keepMediaIds.has(mediaId)
      if (shouldBeActive && ep.isActive === false) {
        if (ep.documentId) await updateEpisodeVersions(strapi, ep.documentId, { isActive: true })
      } else if (!shouldBeActive && ep.isActive !== false) {
        if (ep.documentId) await updateEpisodeVersions(strapi, ep.documentId, { isActive: false })
      }
    }
  }

  return pruned
}

export default ({ strapi }) => ({
  async upsertShowEpisodes(source: { id: number; documentId: string }, items: Array<{
    youtubeVideoId: string
    title: string
    description: string
    thumbnailUrl: string
    publishedAt: string
    durationSeconds?: number
    mediaSourceId: number
    playlistPosition?: number | null
  }>) {
    const shows = await findShowsLinkedToSource(strapi, source)

    if (!shows?.length) {
      return { episodesCreated: 0, episodesUpdated: 0, episodesNumbered: 0 }
    }

    let episodesCreated = 0
    let episodesUpdated = 0
    let episodesNumbered = 0

    for (const show of shows) {
      try {
        await collapseDuplicateEpisodes(strapi, show.documentId)
      } catch (error) {
        strapi.log.error(
          `Duplicate episode cleanup failed for show ${show.documentId}: ${
            error instanceof Error ? error.message : 'unknown'
          }`,
        )
      }
      const linked = await episodeIndexForShow(strapi, show.documentId)
      for (const item of items) {
        try {
        const externalId = String(item.youtubeVideoId || '').trim()
        const existingHit =
          linked.get(`id:${item.mediaSourceId}`) ||
          (externalId ? linked.get(`ext:${externalId}`) : undefined)
        const existing = existingHit?.id
          ? await strapi.db.query('api::show-episode.show-episode').findOne({
              where: { id: existingHit.id },
            })
          : existingHit
            ? { documentId: existingHit.documentId }
            : null

        const episodeData = {
          title: clipText(item.title, 100) || 'Episode',
          description: clipText(item.description, 2000),
          durationSeconds: durationOrNull(item.durationSeconds),
          isActive: true,
          mediaSource: item.mediaSourceId,
          show: show.id,
        }

        if (existing) {
          // YouTube is source of truth for synced episode title/description/duration.
          // Keep isActive as editor-owned (disable in CMS without unlinking the video).
          const patch: Record<string, unknown> = {
            title: episodeData.title,
            description: episodeData.description,
          }
          if (episodeData.durationSeconds != null) {
            patch.durationSeconds = episodeData.durationSeconds
          }
          if (existing.documentId) {
            await updateEpisodeVersions(strapi, existing.documentId, patch)
          }
          if (item.publishedAt && existing.documentId) {
            const cmsMs = existing.publishedAt ? new Date(existing.publishedAt).getTime() : NaN
            const createdMs = existing.createdAt ? new Date(existing.createdAt).getTime() : NaN
            const youtubeMs = new Date(item.publishedAt).getTime()
            const looksLikeSyncStamp =
              !Number.isFinite(cmsMs) ||
              (Number.isFinite(createdMs) && Math.abs(cmsMs - createdMs) < 5000)
            const drifted =
              Number.isFinite(cmsMs) &&
              Number.isFinite(youtubeMs) &&
              Math.abs(cmsMs - youtubeMs) > 60_000
            if (looksLikeSyncStamp || drifted) {
              await setDocumentPublishedAt(
                strapi,
                'api::show-episode.show-episode',
                existing.documentId,
                item.publishedAt,
              )
            }
          }
          episodesUpdated += 1
        } else {
          const slug = await uniqueEpisodeSlug(strapi, slugify(item.title))
          const created = await createShowEpisode(strapi, {
            title: item.title,
            description: item.description,
            durationSeconds: item.durationSeconds ?? null,
            slug,
            showDocumentId: show.documentId,
            mediaSourceId: item.mediaSourceId,
            publishedAt: item.publishedAt,
          })
          if (created?.documentId) {
            const hit = { id: 0, documentId: created.documentId }
            linked.set(`id:${item.mediaSourceId}`, hit)
            if (externalId) linked.set(`ext:${externalId}`, hit)
            episodesCreated += 1
          }
        }
        } catch (error) {
          strapi.log.error(
            `Episode sync failed for ${item.youtubeVideoId} on show ${show.documentId}: ${
              error instanceof Error ? error.message : 'unknown'
            }`,
          )
        }
      }

      try {
        episodesNumbered += await assignMissingEpisodeNumbers(strapi, show)
      } catch (error) {
        strapi.log.error(
          `Episode numbering failed for show ${show.documentId}: ${
            error instanceof Error ? error.message : 'unknown'
          }`,
        )
      }
    }

    return { episodesCreated, episodesUpdated, episodesNumbered }
  },

  async syncSource(documentId: string, options?: { reason?: SyncReason }) {
    const reason: SyncReason = options?.reason === 'schedule' ? 'schedule' : 'manual'
    const source = await strapi.documents('api::youtube-source.youtube-source').findOne({
      documentId,
    })
    if (!source) {
      throw new Error('YouTube source not found')
    }
    if (!source.active || !source.syncEnabled) {
      return { imported: 0, updated: 0, skipped: true }
    }
    if (reason === 'schedule') {
      const skip = skipScheduledSyncReason(source)
      if (skip) {
        return { imported: 0, updated: 0, skipped: true, reason: skip }
      }
    }

    const youtube = strapi.service('api::youtube-source.youtube')
    const normalizer = strapi.service('api::youtube-source.youtube-normalizer')

    // Persist cleaned IDs when editors pasted full YouTube URLs.
    const rawChannelId = String(source.channelId || '').trim()
    const cleaned = {
      playlistId: source.playlistId
        ? normalizeYoutubePlaylistId(source.playlistId)
        : source.playlistId,
      videoId: source.videoId ? normalizeYoutubeVideoId(source.videoId) : source.videoId,
      channelId: source.channelId
        ? normalizeYoutubeChannelId(source.channelId)
        : source.channelId,
      username: source.username ? normalizeYoutubeUsername(source.username) : source.username,
    }

    // Heal @handle URLs pasted into Channel ID — but never for playlist sources
    // (playlist sync must stay scoped to playlistId only).
    if (
      source.sourceType !== 'playlist' &&
      !cleaned.username &&
      rawChannelId &&
      !isYoutubeChannelId(rawChannelId)
    ) {
      const handleFromChannel = normalizeYoutubeUsername(rawChannelId)
      if (handleFromChannel) cleaned.username = handleFromChannel
    }

    const idPatch: Record<string, string | null> = {}
    for (const key of ['playlistId', 'videoId', 'channelId', 'username'] as const) {
      const next = cleaned[key] || null
      const prev = source[key] || null
      if (next !== prev) {
        idPatch[key] = next
        source[key] = next
      }
    }

    // If the declared type has no matching id, pick the best available type.
    // Prefer an explicit playlistId over channel/username so editors who only
    // paste a playlist stay on playlist sync.
    const inferredType = (() => {
      if (source.sourceType === 'playlist' && source.playlistId) return 'playlist'
      if (source.playlistId && source.sourceType !== 'channel' && source.sourceType !== 'username') {
        return 'playlist'
      }
      if (source.sourceType === 'channel' && isYoutubeChannelId(source.channelId)) return 'channel'
      if (source.sourceType === 'username' && source.username) return 'username'
      if (source.sourceType === 'video' && source.videoId) return 'video'
      if (source.playlistId) return 'playlist'
      if (isYoutubeChannelId(source.channelId)) return 'channel'
      if (source.username) return 'username'
      if (source.videoId) return 'video'
      return source.sourceType
    })()
    if (inferredType && inferredType !== source.sourceType) {
      idPatch.sourceType = inferredType
      source.sourceType = inferredType
    }

    // Playlist sources should not carry channel/username fields — those make it
    // look like a channel sync and confuse editors. Attribution still resolves
    // the owner channel in-memory below.
    if (source.sourceType === 'playlist') {
      if (source.channelId) {
        idPatch.channelId = null
        source.channelId = null
      }
      if (source.channelUrl) {
        idPatch.channelUrl = null
        source.channelUrl = null
      }
      if (source.username) {
        idPatch.username = null
        source.username = null
      }
    }

    if (Object.keys(idPatch).length) {
      await strapi.db.query('api::youtube-source.youtube-source').update({
        where: { id: source.id },
        data: idPatch,
      })
    }

    // Resolve playlist owner for traffic attribution only (do not persist on the source).
    let attributionChannelId = source.channelId || null
    let attributionChannelUrl = source.channelUrl || null
    let attributionChannelTitle: string | null = source.channelTitle || null
    const fullCatalogue = wantsFullCatalogue(source, reason)
    if (
      source.sourceType === 'playlist' &&
      source.playlistId &&
      fullCatalogue &&
      !isYoutubeQuotaCircuitOpen()
    ) {
      try {
        const meta = await youtube.fetchPlaylistMeta(source.playlistId)
        if (meta?.channelId) {
          attributionChannelId = meta.channelId
          attributionChannelUrl = `https://www.youtube.com/channel/${meta.channelId}`
          attributionChannelTitle = meta.channelTitle || attributionChannelTitle
        }
      } catch (error) {
        strapi.log.warn(
          `Could not resolve playlist owner channel for ${source.playlistId}: ${
            error instanceof Error ? error.message : 'unknown'
          }`,
        )
      }
    }

    const missingIdentifiersError = () => {
      const type = String(source.sourceType || 'unknown')
      const hint =
        type === 'video'
          ? 'Set a Video ID, or change Source type to Username/Channel/Playlist.'
          : type === 'playlist'
            ? 'Set a Playlist ID.'
            : type === 'channel'
              ? 'Set a Channel ID (UC…).'
              : type === 'username'
                ? 'Set a Username / @handle.'
                : 'Check Source type and identifiers.'
      return new Error(`Source is missing required identifiers for type “${type}”. ${hint}`)
    }

    const loadFromRss = async (): Promise<YoutubeListItem[]> => {
      if (source.sourceType === 'playlist' && source.playlistId) {
        return youtube.fetchFeedVideos({ playlistId: source.playlistId })
      }
      if (source.sourceType === 'channel' && source.channelId) {
        return youtube.fetchFeedVideos({ channelId: source.channelId })
      }
      if (source.sourceType === 'username') {
        let channelId = source.channelId
        if (!channelId && source.username && !isYoutubeQuotaCircuitOpen()) {
          channelId = await youtube.resolveChannelIdFromUsername(source.username)
          if (channelId && channelId !== source.channelId) {
            await strapi.db.query('api::youtube-source.youtube-source').update({
              where: { id: source.id },
              data: { channelId },
            })
            source.channelId = channelId
          }
        }
        if (!channelId) {
          throw new Error('Username source has no channel ID for RSS fallback. Run a full sync after quota resets.')
        }
        return youtube.fetchFeedVideos({ channelId })
      }
      throw missingIdentifiersError()
    }

    const loadFromApi = async (): Promise<YoutubeListItem[]> => {
      if (source.sourceType === 'playlist' && source.playlistId) {
        return youtube.fetchPlaylistVideos(source.playlistId, { enrich: false })
      }
      if (source.sourceType === 'channel' && source.channelId) {
        return youtube.fetchChannelUploads(source.channelId, { enrich: false })
      }
      if (source.sourceType === 'username' && source.username) {
        const channelId = await youtube.resolveChannelIdFromUsername(source.username)
        if (channelId && channelId !== source.channelId) {
          await strapi.db.query('api::youtube-source.youtube-source').update({
            where: { id: source.id },
            data: { channelId },
          })
          source.channelId = channelId
        }
        return youtube.fetchChannelUploads(channelId, { enrich: false })
      }
      if (source.sourceType === 'video' && source.videoId) {
        const one = await youtube.fetchVideo(source.videoId)
        return one ? [one] : []
      }
      throw missingIdentifiersError()
    }

    let items: YoutubeListItem[] = []
    let catalogueComplete = false
    try {
      if (source.sourceType === 'video') {
        items = await loadFromApi()
        catalogueComplete = true
      } else if (fullCatalogue) {
        try {
          items = await loadFromApi()
          catalogueComplete = true
        } catch (error) {
          if (!isYoutubeQuotaExceededError(error)) throw error
          strapi.log.warn(
            `YouTube quota exceeded for ${documentId}; falling back to public RSS feed`,
          )
          items = await loadFromRss()
        }
      } else {
        items = await loadFromRss()
      }
      items = await enrichMissingVideoDetails(strapi, youtube, items)
    } catch (error) {
      const quota = isYoutubeQuotaExceededError(error)
      const message = formatSyncFailure(error)
      try {
        await ensureEpisodesForSyncedVideos(strapi, source)
      } catch (backfillError) {
        strapi.log.error(
          `Episode backfill failed for ${documentId}: ${
            backfillError instanceof Error ? backfillError.message : 'unknown'
          }`,
        )
      }
      await strapi.db.query('api::youtube-source.youtube-source').update({
        where: { id: source.id },
        data: {
          // Quota is not a broken source. RSS success is recorded as ok:rss above;
          // a quota failure with no feed still must not stay an `error:` row.
          lastSyncStatus: quota ? 'paused:quota' : `error: ${message}`,
          lastSyncedAt: new Date().toISOString(),
        },
      })
      throw error
    }

    let imported = 0
    let updated = 0
    const upsertPayload: Array<{
      youtubeVideoId: string
      title: string
      description: string
      thumbnailUrl: string
      publishedAt: string
      durationSeconds?: number
      mediaSourceId: number
      playlistPosition?: number | null
    }> = []

    const attribution = {
      channelId: attributionChannelId,
      channelUrl: attributionChannelUrl,
      youtubeSourceDocumentId: source.documentId || null,
      youtubeSourceId: source.id ?? null,
    }

    // Keep the playlist/video catalogue media-source in sync with attribution.
    try {
      const { syncMediaSourceFromYoutubeSource } = await import(
        '../../../utils/youtube-media-source'
      )
      await syncMediaSourceFromYoutubeSource(strapi, {
        id: source.id,
        documentId: source.documentId,
        displayTitle: source.displayTitle,
        sourceType: source.sourceType,
        playlistId: source.playlistId,
        videoId: source.videoId,
        channelId: attributionChannelId,
        channelUrl: attributionChannelUrl,
        channelTitle: attributionChannelTitle,
      })
    } catch (error) {
      strapi.log.warn(
        `YouTube source media-source sync skipped: ${
          error instanceof Error ? error.message : 'unknown'
        }`,
      )
    }

    for (const raw of items) {
      if (isExcludedYoutubeVideoTitle(raw.title)) continue
      const normalized = normalizer.normalize(raw, attribution)
      const existing = await strapi.db.query('api::synced-video.synced-video').findOne({
        where: { youtubeVideoId: normalized.youtubeVideoId },
      })

      if (!catalogueComplete && existing) {
        if (
          normalized.durationSeconds != null &&
          existing.durationSeconds == null
        ) {
          await strapi.db.query('api::synced-video.synced-video').update({
            where: { id: existing.id },
            data: { durationSeconds: normalized.durationSeconds },
          })
          const mediaId =
            typeof existing.mediaSource === 'number'
              ? existing.mediaSource
              : existing.mediaSource?.id
          if (typeof mediaId === 'number') {
            await strapi.db.query('api::media-source.media-source').update({
              where: { id: mediaId },
              data: { durationSeconds: normalized.durationSeconds },
            })
          }
          updated += 1
        }
        continue
      }

      let mediaSourceId = existing?.mediaSource
      const mediaPayload = normalized.mediaSource

      if (mediaSourceId) {
        await strapi.db.query('api::media-source.media-source').update({
          where: { id: mediaSourceId },
          data: mediaPayload,
        })
      } else {
        const existingMedia = await strapi.db.query('api::media-source.media-source').findOne({
          where: {
            provider: 'youtube',
            externalId: normalized.youtubeVideoId,
          },
        })
        if (existingMedia) {
          mediaSourceId = existingMedia.id
          await strapi.db.query('api::media-source.media-source').update({
            where: { id: mediaSourceId },
            data: mediaPayload,
          })
        } else {
          const createdMedia = await strapi.db.query('api::media-source.media-source').create({
            data: mediaPayload,
          })
          mediaSourceId = createdMedia.id
        }
      }

      const videoData: Record<string, unknown> = {
        youtubeVideoId: normalized.youtubeVideoId,
        title: normalized.title,
        description: normalized.description,
        thumbnailUrl: normalized.thumbnailUrl,
        publishedAt: normalized.publishedAt,
        channelTitle: normalized.channelTitle,
        durationSeconds: normalized.durationSeconds,
        externalUrl: normalized.externalUrl,
        syncedAt: new Date().toISOString(),
        mediaSource: mediaSourceId,
        youtubeSource: source.id,
      }
      if (catalogueComplete) {
        videoData.playlistPosition =
          typeof normalized.playlistPosition === 'number' ? normalized.playlistPosition : null
      }

      if (existing) {
        await strapi.db.query('api::synced-video.synced-video').update({
          where: { id: existing.id },
          data: videoData,
        })
        updated += 1
      } else {
        await strapi.db.query('api::synced-video.synced-video').create({
          data: videoData,
        })
        imported += 1
      }

      upsertPayload.push({
        youtubeVideoId: normalized.youtubeVideoId,
        title: normalized.title,
        description: normalized.description,
        thumbnailUrl: normalized.thumbnailUrl,
        publishedAt: normalized.publishedAt,
        durationSeconds: normalized.durationSeconds,
        mediaSourceId,
        playlistPosition:
          typeof normalized.playlistPosition === 'number' ? normalized.playlistPosition : null,
      })
    }

    const episodeResult = await this.upsertShowEpisodes(source, upsertPayload)
    // RSS syncs skip videos already in the catalogue, so a show linked after
    // the import would stay empty. Fill episodes from every synced video.
    let backfill = { episodesCreated: 0, episodesUpdated: 0, episodesNumbered: 0 }
    try {
      backfill = await ensureEpisodesForSyncedVideos(strapi, source)
    } catch (error) {
      strapi.log.error(
        `Episode backfill failed for ${documentId}: ${
          error instanceof Error ? error.message : 'unknown'
        }`,
      )
    }
    const episodeTotals = {
      episodesCreated: episodeResult.episodesCreated + backfill.episodesCreated,
      episodesUpdated: episodeResult.episodesUpdated + backfill.episodesUpdated,
      episodesNumbered: episodeResult.episodesNumbered + backfill.episodesNumbered,
    }

    let pruned = 0
    if (source.sourceType === 'playlist' && catalogueComplete) {
      pruned = await pruneSourceToSyncedItems(strapi, source, upsertPayload)
    }

    const total = await strapi.db.query('api::synced-video.synced-video').count({
      where: { youtubeSource: source.id },
    })

    await strapi.db.query('api::youtube-source.youtube-source').update({
      where: { id: source.id },
      data: {
        lastSyncedAt: new Date().toISOString(),
        lastSyncStatus: catalogueComplete ? 'ok' : 'ok:rss',
        videosImported: total,
      },
    })

    strapi.log.info(
      `YouTube sync complete for source ${documentId}: imported=${imported} updated=${updated} pruned=${pruned} episodesCreated=${episodeTotals.episodesCreated} episodesUpdated=${episodeTotals.episodesUpdated} episodesNumbered=${episodeTotals.episodesNumbered}`,
    )

    return { imported, updated, pruned, total, ...episodeTotals }
  },

  async syncShow(showDocumentId: string) {
    const show = await strapi.documents('api::show.show').findOne({
      documentId: showDocumentId,
      populate: ['youtubeSource'],
      status: 'draft',
    })
    if (!show) {
      throw new Error('Show not found')
    }
    const source = show.youtubeSource
    if (!source?.documentId) {
      throw new Error('Show has no YouTube source configured')
    }
    return this.syncSource(source.documentId, { reason: 'manual' })
  },

  /** Repair episodeNumber (+ sync-stamped publishedAt) for every show without hitting YouTube. */
  async renumberAllEpisodes() {
    const updated = await backfillMissingEpisodeNumbers(strapi)
    return { updated }
  },

  async syncAllEnabledSources(options?: { reason?: SyncReason }) {
    const reason: SyncReason = options?.reason === 'manual' ? 'manual' : 'schedule'
    const sources = await strapi.documents('api::youtube-source.youtube-source').findMany({
      filters: { active: true, syncEnabled: true },
      limit: 100,
    })
    const results = []
    for (const source of sources) {
      try {
        results.push({
          documentId: source.documentId,
          ...(await this.syncSource(source.documentId, { reason })),
        })
      } catch (error) {
        strapi.log.error(
          `YouTube sync failed for ${source.documentId}: ${
            error instanceof Error ? error.message : 'unknown'
          }`,
        )
        results.push({ documentId: source.documentId, error: true })
      }
    }

    // Renumber episodes by publishedAt (repairs playlist-position mistakes).
    try {
      const numbered = await backfillMissingEpisodeNumbers(strapi)
      if (numbered > 0) {
        strapi.log.info(`Episode number backfill updated ${numbered} episode(s)`)
      }
    } catch (error) {
      strapi.log.warn(
        `Episode number backfill failed: ${
          error instanceof Error ? error.message : 'unknown'
        }`,
      )
    }

    return results
  },
})
