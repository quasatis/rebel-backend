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
import { isExcludedYoutubeVideoTitle, type YoutubeListItem } from './youtube'

type SyncReason = 'schedule' | 'manual'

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

const DUPLICATE_DELETE_BATCH = 400
const MAX_COLLAPSE_DELETES_PER_SYNC = 1200

type DraftEpisodePreview = {
  documentId: string
  title: string
  episodeNumber: number | null
  showDocumentId: string | null
  showTitle: string | null
}

type EpisodeSqlTables = {
  episodes: string
  shows: string
  media: string
  showLinkTable: string
  showEpisodeCol: string
  showCol: string
  mediaLinkTable: string
  mediaEpisodeCol: string
  mediaCol: string
}

function episodeSqlTables(strapi: any): EpisodeSqlTables | null {
  const episodeMeta = strapi.db.metadata.get('api::show-episode.show-episode')
  const showMeta = strapi.db.metadata.get('api::show.show')
  const mediaMeta = strapi.db.metadata.get('api::media-source.media-source')
  const showJoin = episodeMeta?.attributes?.show?.joinTable
  const mediaJoin = episodeMeta?.attributes?.mediaSource?.joinTable
  if (
    !episodeMeta?.tableName ||
    !showMeta?.tableName ||
    !mediaMeta?.tableName ||
    !showJoin?.name ||
    !showJoin.joinColumn?.name ||
    !showJoin.inverseJoinColumn?.name ||
    !mediaJoin?.name ||
    !mediaJoin.joinColumn?.name ||
    !mediaJoin.inverseJoinColumn?.name
  ) {
    return null
  }
  return {
    episodes: episodeMeta.tableName,
    shows: showMeta.tableName,
    media: mediaMeta.tableName,
    showLinkTable: showJoin.name,
    showEpisodeCol: showJoin.joinColumn.name,
    showCol: showJoin.inverseJoinColumn.name,
    mediaLinkTable: mediaJoin.name,
    mediaEpisodeCol: mediaJoin.joinColumn.name,
    mediaCol: mediaJoin.inverseJoinColumn.name,
  }
}

async function deleteEpisodeRowsByIds(strapi: any, ids: number[]): Promise<number> {
  if (!ids.length) return 0
  const meta = strapi.db.metadata.get('api::show-episode.show-episode')
  const knex = strapi.db.connection
  let removed = 0
  const chunkSize = 200
  for (let offset = 0; offset < ids.length; offset += chunkSize) {
    const chunk = ids.slice(offset, offset + chunkSize)
    for (const attribute of Object.values(meta.attributes || {}) as Array<{
      joinTable?: { name?: string; joinColumn?: { name?: string } }
    }>) {
      const join = attribute?.joinTable
      if (!join?.name || !join.joinColumn?.name) continue
      try {
        await knex(join.name).whereIn(join.joinColumn.name, chunk).del()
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
        .whereIn('related_id', chunk)
        .where({ related_type: 'api::show-episode.show-episode' })
        .del()
    } catch {
      // Morph table is not present on every database.
    }
    removed += Number(await knex(meta.tableName).whereIn('id', chunk).del()) || 0
  }
  return removed
}

async function idsOfDuplicateEpisodeRows(
  strapi: any,
  showDocumentId: string,
  limit: number,
): Promise<number[]> {
  const t = episodeSqlTables(strapi)
  if (!t) return []
  const safeLimit = Math.max(1, Math.min(500, Math.floor(limit)))
  const knex = strapi.db.connection
  // Only collapse *different documents* that share a YouTube external_id.
  // Draft + published rows of the same documentId also share media links; treating
  // those as duplicates deleted the published row and made episodes look draft again.
  const sql = `
    SELECT e.id AS id
    FROM \`${t.episodes}\` e
    INNER JOIN \`${t.showLinkTable}\` sl ON sl.\`${t.showEpisodeCol}\` = e.id
    INNER JOIN \`${t.shows}\` sh ON sh.id = sl.\`${t.showCol}\`
    INNER JOIN \`${t.mediaLinkTable}\` ml ON ml.\`${t.mediaEpisodeCol}\` = e.id
    INNER JOIN \`${t.media}\` m ON m.id = ml.\`${t.mediaCol}\`
    INNER JOIN (
      SELECT
        per_doc.ext AS ext,
        SUBSTRING_INDEX(GROUP_CONCAT(per_doc.document_id ORDER BY per_doc.min_id ASC), ',', 1) AS keep_doc
      FROM (
        SELECT
          m2.external_id AS ext,
          e2.document_id AS document_id,
          MIN(e2.id) AS min_id
        FROM \`${t.episodes}\` e2
        INNER JOIN \`${t.showLinkTable}\` sl2 ON sl2.\`${t.showEpisodeCol}\` = e2.id
        INNER JOIN \`${t.shows}\` sh2 ON sh2.id = sl2.\`${t.showCol}\`
        INNER JOIN \`${t.mediaLinkTable}\` ml2 ON ml2.\`${t.mediaEpisodeCol}\` = e2.id
        INNER JOIN \`${t.media}\` m2 ON m2.id = ml2.\`${t.mediaCol}\`
        WHERE sh2.document_id = ?
          AND m2.external_id IS NOT NULL AND m2.external_id != ''
        GROUP BY m2.external_id, e2.document_id
      ) per_doc
      GROUP BY per_doc.ext
      HAVING COUNT(*) > 1
    ) keeper ON m.external_id = keeper.ext AND e.document_id <> keeper.keep_doc
    WHERE sh.document_id = ?
    ORDER BY e.id ASC
    LIMIT ${safeLimit}
  `
  const result = await knex.raw(sql, [showDocumentId, showDocumentId])
  const rows = Array.isArray(result?.[0]) ? result[0] : result
  return (rows || [])
    .map((row: { id?: number }) => Number(row.id))
    .filter((id: number) => Number.isInteger(id) && id > 0)
}

/**
 * Remove duplicate imports in batches. Never loads the full catalogue into memory.
 * Keeps the oldest row (lowest id) per YouTube external_id.
 */
async function collapseDuplicateEpisodes(
  strapi: any,
  showDocumentId: string,
  options?: { maxDeletes?: number },
): Promise<number> {
  const budget = Math.max(
    0,
    Math.min(
      options?.maxDeletes ?? MAX_COLLAPSE_DELETES_PER_SYNC,
      20_000,
    ),
  )
  let removed = 0
  let batches = 0
  while (removed < budget && batches < 32) {
    const ids = await idsOfDuplicateEpisodeRows(
      strapi,
      showDocumentId,
      Math.min(DUPLICATE_DELETE_BATCH, budget - removed),
    )
    if (!ids.length) break
    // #region agent log
    try {
      const sample = await strapi.db.query('api::show-episode.show-episode').findMany({
        where: { id: { $in: ids.slice(0, 20) } },
        select: ['id', 'documentId', 'publishedAt'],
      })
      const publishedDoomed = (sample || []).filter((row: { publishedAt?: string | null }) =>
        Boolean(row.publishedAt),
      ).length
      fetch('http://127.0.0.1:7942/ingest/62e9c20b-80f7-427e-9c94-2f7fa55442a7',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'de98c3'},body:JSON.stringify({sessionId:'de98c3',runId:'post-fix',hypothesisId:'R1',location:'youtube-sync.ts:collapseDuplicateEpisodes',message:'collapse batch about to delete',data:{showDocumentId,batchSize:ids.length,sampleCount:(sample||[]).length,publishedDoomed,sample:(sample||[]).slice(0,8).map((r: {id?:number;documentId?:string;publishedAt?:string|null})=>({id:r.id,documentId:r.documentId,hasPublishedAt:Boolean(r.publishedAt)}))},timestamp:Date.now()})}).catch(()=>{});
    } catch {
      /* ignore probe errors */
    }
    // #endregion
    const count = await deleteEpisodeRowsByIds(strapi, ids)
    removed += count
    batches += 1
    if (count === 0) break
  }
  if (removed > 0) {
    strapi.log.info(
      `Collapsed ${removed} duplicate episode row(s) on show ${showDocumentId}`,
    )
  }
  return removed
}

async function isShowLiveOnSite(strapi: any, showDocumentId: string): Promise<boolean> {
  const published = await strapi.db.query('api::show.show').findOne({
    where: { documentId: showDocumentId, publishedAt: { $notNull: true } },
    select: ['id'],
  })
  return Boolean(published)
}

/** Draft episodes are visible in the backoffice but invisible on the public API. */
/**
 * True draft episode documentIds for a show: no published version exists.
 * Avoids documents API `status:'draft'` which also returns draft branches of
 * already-published episodes and can stall publish on the first page.
 */
async function listTrueDraftEpisodeIdsForShow(
  strapi: any,
  showDocumentId: string,
  limit: number,
): Promise<string[]> {
  const episodeMeta = strapi.db.metadata.get('api::show-episode.show-episode') as {
    tableName?: string
    attributes?: Record<string, { columnName?: string }>
  }
  const showMeta = strapi.db.metadata.get('api::show.show') as {
    tableName?: string
    attributes?: Record<string, { columnName?: string }>
  }
  const tables = episodeSqlTables(strapi)
  const quote = (value: string | undefined, label: string) => {
    if (!value || !/^[A-Za-z0-9_]+$/.test(value)) {
      throw new Error(`Missing SQL identifier for ${label}`)
    }
    return `\`${value}\``
  }
  const col = (
    meta: { attributes?: Record<string, { columnName?: string }> } | undefined,
    attribute: string,
  ) => quote(meta?.attributes?.[attribute]?.columnName, attribute)
  if (!episodeMeta?.tableName || !showMeta?.tableName || !tables) return []

  const safeLimit = Math.max(1, Math.min(10_000, Math.floor(limit) || 1))
  const episodes = quote(episodeMeta.tableName, 'episodes')
  const shows = quote(showMeta.tableName, 'shows')
  const link = quote(tables.showLinkTable, 'show link')
  const episodeId = col(episodeMeta, 'id')
  const documentId = col(episodeMeta, 'documentId')
  const publishedAt = col(episodeMeta, 'publishedAt')
  const updatedAt = col(episodeMeta, 'updatedAt')
  const showId = col(showMeta, 'id')
  const showDocumentIdCol = col(showMeta, 'documentId')
  const linkEpisode = quote(tables.showEpisodeCol, 'show episode column')
  const linkShow = quote(tables.showCol, 'show column')
  const knex = strapi.db.connection
  const sql = `
    SELECT e.${documentId} AS documentId
    FROM ${episodes} e
    INNER JOIN (
      SELECT ${documentId} AS document_id, MAX(${episodeId}) AS id
      FROM ${episodes}
      GROUP BY ${documentId}
      HAVING SUM(${publishedAt} IS NOT NULL) = 0
    ) draft ON draft.id = e.${episodeId}
    INNER JOIN ${link} sl ON sl.${linkEpisode} = e.${episodeId}
    INNER JOIN ${shows} sh ON sh.${showId} = sl.${linkShow}
    WHERE sh.${showDocumentIdCol} = ?
    ORDER BY e.${updatedAt} DESC
    LIMIT ${safeLimit}
  `
  const result = await knex.raw(sql, [showDocumentId])
  const rows = Array.isArray(result?.[0]) ? result[0] : result
  return (rows || [])
    .map((row: { documentId?: string }) => String(row.documentId || '').trim())
    .filter(Boolean)
}

async function listTrueDraftEpisodesForPublish(
  strapi: any,
  options: { limit: number; requireLiveShow: boolean },
): Promise<Array<{ documentId: string; showDocumentId: string | null }>> {
  const episodeMeta = strapi.db.metadata.get('api::show-episode.show-episode') as {
    tableName?: string
    attributes?: Record<string, { columnName?: string }>
  }
  const showMeta = strapi.db.metadata.get('api::show.show') as {
    tableName?: string
    attributes?: Record<string, { columnName?: string }>
  }
  const tables = episodeSqlTables(strapi)
  const quote = (value: string | undefined, label: string) => {
    if (!value || !/^[A-Za-z0-9_]+$/.test(value)) {
      throw new Error(`Missing SQL identifier for ${label}`)
    }
    return `\`${value}\``
  }
  const col = (
    meta: { attributes?: Record<string, { columnName?: string }> } | undefined,
    attribute: string,
  ) => quote(meta?.attributes?.[attribute]?.columnName, attribute)
  if (!episodeMeta?.tableName || !showMeta?.tableName || !tables) return []

  const safeLimit = Math.max(1, Math.min(500_000, Math.floor(options.limit) || 1))
  const episodes = quote(episodeMeta.tableName, 'episodes')
  const shows = quote(showMeta.tableName, 'shows')
  const link = quote(tables.showLinkTable, 'show link')
  const episodeId = col(episodeMeta, 'id')
  const documentId = col(episodeMeta, 'documentId')
  const publishedAt = col(episodeMeta, 'publishedAt')
  const updatedAt = col(episodeMeta, 'updatedAt')
  const showId = col(showMeta, 'id')
  const showDocumentIdCol = col(showMeta, 'documentId')
  const showPublishedAt = col(showMeta, 'publishedAt')
  const linkEpisode = quote(tables.showEpisodeCol, 'show episode column')
  const linkShow = quote(tables.showCol, 'show column')
  const liveFilter = options.requireLiveShow
    ? `AND EXISTS (
        SELECT 1 FROM ${shows} live
        WHERE live.${showDocumentIdCol} = sh.${showDocumentIdCol}
          AND live.${showPublishedAt} IS NOT NULL
      )`
    : ''
  const knex = strapi.db.connection
  const sql = `
    SELECT
      e.${documentId} AS documentId,
      sh.${showDocumentIdCol} AS showDocumentId
    FROM ${episodes} e
    INNER JOIN (
      SELECT ${documentId} AS document_id, MAX(${episodeId}) AS id
      FROM ${episodes}
      GROUP BY ${documentId}
      HAVING SUM(${publishedAt} IS NOT NULL) = 0
    ) draft ON draft.id = e.${episodeId}
    LEFT JOIN ${link} sl ON sl.${linkEpisode} = e.${episodeId}
    LEFT JOIN ${shows} sh ON sh.${showId} = sl.${linkShow}
    WHERE 1=1
    ${liveFilter}
    ORDER BY e.${updatedAt} DESC
    LIMIT ${safeLimit}
  `
  const result = await knex.raw(sql)
  const rows = Array.isArray(result?.[0]) ? result[0] : result
  return (rows || [])
    .map(
      (row: { documentId?: string; showDocumentId?: string | null }) => ({
        documentId: String(row.documentId || '').trim(),
        showDocumentId: row.showDocumentId ? String(row.showDocumentId) : null,
      }),
    )
    .filter((row) => row.documentId)
}

async function publishDraftEpisodesForShow(
  strapi: any,
  showDocumentId: string,
  options?: { max?: number; dryRun?: boolean; requireLiveShow?: boolean },
): Promise<number> {
  const requireLiveShow = options?.requireLiveShow !== false
  const showLive = await isShowLiveOnSite(strapi, showDocumentId)
  if (requireLiveShow && !showLive) {
    // #region agent log
    fetch('http://127.0.0.1:7942/ingest/62e9c20b-80f7-427e-9c94-2f7fa55442a7',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'de98c3'},body:JSON.stringify({sessionId:'de98c3',runId:'post-fix',hypothesisId:'F',location:'youtube-sync.ts:publishDraftEpisodesForShow',message:'skipped show not live',data:{showDocumentId,showLive:false},timestamp:Date.now()})}).catch(()=>{});
    // #endregion
    return 0
  }
  const budget = Math.max(0, Math.min(options?.max ?? 500, 10_000))
  if (!budget) return 0

  const ids = await listTrueDraftEpisodeIdsForShow(strapi, showDocumentId, budget)
  // #region agent log
  fetch('http://127.0.0.1:7942/ingest/62e9c20b-80f7-427e-9c94-2f7fa55442a7',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'de98c3'},body:JSON.stringify({sessionId:'de98c3',runId:'post-fix',hypothesisId:'F-G',location:'youtube-sync.ts:publishDraftEpisodesForShow',message:'true draft ids for show',data:{showDocumentId,showLive,budget,trueDraftCount:ids.length,sample:ids.slice(0,5)},timestamp:Date.now()})}).catch(()=>{});
  // #endregion

  let published = 0
  for (const id of ids) {
    if (published >= budget) break
    if (options?.dryRun) {
      published += 1
      continue
    }
    try {
      await strapi.documents('api::show-episode.show-episode').publish({
        documentId: id,
      })
      published += 1
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown'
      strapi.log.warn(
        `Could not publish episode ${id} for show ${showDocumentId}: ${message}`,
      )
    }
  }
  if (published > 0) {
    strapi.log.info(`Published ${published} draft episode(s) for show ${showDocumentId}`)
  }
  return published
}

async function findEpisodeForVideo(
  strapi: any,
  showDocumentId: string,
  mediaSourceId: number,
  externalId: string,
) {
  const base = {
    show: { documentId: { $eq: showDocumentId } },
  }
  const byMedia = await strapi.documents('api::show-episode.show-episode').findMany({
    filters: { ...base, mediaSource: { id: { $eq: mediaSourceId } } },
    status: 'draft',
    limit: 1,
    sort: 'id:asc',
  })
  if (byMedia?.[0]) return byMedia[0]
  const ext = String(externalId || '').trim()
  if (!ext) return null
  const byExternal = await strapi.documents('api::show-episode.show-episode').findMany({
    filters: { ...base, mediaSource: { externalId: { $eq: ext } } },
    status: 'draft',
    limit: 1,
    sort: 'id:asc',
  })
  return byExternal?.[0] || null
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
  let branch = publishedShow ? 'published-create' : 'show-not-live'
  let publishError: string | null = null
  if (publishedShow) {
    try {
      created = await strapi.documents('api::show-episode.show-episode').create({
        data,
        status: 'published',
      })
    } catch (error) {
      publishError = error instanceof Error ? error.message : 'unknown'
      branch = 'published-create-failed'
      strapi.log.warn(
        `Published episode create failed for show ${input.showDocumentId}; saving a draft: ${publishError}`,
      )
    }
  }
  if (!created?.documentId) {
    if (branch === 'published-create') branch = 'published-create-empty'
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
      await collapseDuplicateEpisodes(strapi, show.documentId, {
        maxDeletes: 400,
      })
    } catch (error) {
      strapi.log.error(
        `Duplicate episode cleanup failed for show ${show.documentId}: ${
          error instanceof Error ? error.message : 'unknown'
        }`,
      )
    }
    const seenInRun = new Set<string>()

    for (const video of videos) {
      const media = video.mediaSource
      const mediaId = typeof media === 'number' ? media : media?.id
      const externalId = String(
        (typeof media === 'object' && media?.externalId) || video.youtubeVideoId || '',
      ).trim()
      if (!mediaId || !externalId) continue
      const cacheKey = `ext:${externalId}`
      if (seenInRun.has(cacheKey)) continue
      const existing = await findEpisodeForVideo(strapi, show.documentId, mediaId, externalId)
      if (existing) {
        seenInRun.add(cacheKey)
        continue
      }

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
          seenInRun.add(cacheKey)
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

    try {
      await publishDraftEpisodesForShow(strapi, show.documentId, { max: 300 })
    } catch (error) {
      strapi.log.error(
        `Publishing draft episodes failed for show ${show.documentId}: ${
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
        await collapseDuplicateEpisodes(strapi, show.documentId, {
          maxDeletes: 400,
        })
      } catch (error) {
        strapi.log.error(
          `Duplicate episode cleanup failed for show ${show.documentId}: ${
            error instanceof Error ? error.message : 'unknown'
          }`,
        )
      }
      const seenInRun = new Set<string>()
      for (const item of items) {
        try {
        const externalId = String(item.youtubeVideoId || '').trim()
        const cacheKey = externalId ? `ext:${externalId}` : `id:${item.mediaSourceId}`
        if (seenInRun.has(cacheKey)) continue
        const existing = await findEpisodeForVideo(
          strapi,
          show.documentId,
          item.mediaSourceId,
          externalId,
        )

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
          seenInRun.add(cacheKey)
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
            seenInRun.add(cacheKey)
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

      try {
        await publishDraftEpisodesForShow(strapi, show.documentId, { max: 300 })
      } catch (error) {
        strapi.log.error(
          `Publishing draft episodes failed for show ${show.documentId}: ${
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

  /**
   * Delete copied show episodes in bounded batches (safe for large catalogues).
   * Call repeatedly until `removed` is 0.
   */
  async collapseAllDuplicateEpisodes(options?: { maxDeletes?: number }) {
    const budget = Math.max(100, Math.min(options?.maxDeletes ?? 5000, 25_000))
    const shows = await strapi.documents('api::show.show').findMany({
      status: 'draft',
      limit: 200,
    })
    let removed = 0
    const perShow: Array<{ showDocumentId: string; removed: number }> = []
    for (const show of shows || []) {
      if (!show?.documentId || removed >= budget) break
      const count = await collapseDuplicateEpisodes(strapi, show.documentId, {
        maxDeletes: budget - removed,
      })
      if (count > 0) {
        perShow.push({ showDocumentId: show.documentId, removed: count })
        removed += count
      }
    }
    return { removed, showsTouched: perShow.length, perShow }
  },

  /**
   * Unpublished show episodes (no published version), newest first, plus the total.
   * Draft copies of already-published episodes are excluded.
   */
  async listDraftEpisodes(options?: { limit?: number }) {
    const limit = Math.min(20, Math.max(1, Math.floor(Number(options?.limit) || 8)))
    const episodeMeta = strapi.db.metadata.get('api::show-episode.show-episode') as {
      tableName?: string
      attributes?: Record<string, { columnName?: string }>
    }
    const showMeta = strapi.db.metadata.get('api::show.show') as {
      tableName?: string
      attributes?: Record<string, { columnName?: string }>
    }
    const tables = episodeSqlTables(strapi)
    const quote = (value: string | undefined, label: string) => {
      if (!value || !/^[A-Za-z0-9_]+$/.test(value)) {
        throw new Error(`Missing SQL identifier for ${label}`)
      }
      return `\`${value}\``
    }
    const col = (
      meta: { attributes?: Record<string, { columnName?: string }> } | undefined,
      attribute: string,
    ) => quote(meta?.attributes?.[attribute]?.columnName, attribute)

    if (!episodeMeta?.tableName || !showMeta?.tableName || !tables) {
      return { total: 0, episodes: [] as DraftEpisodePreview[] }
    }

    const episodes = quote(episodeMeta.tableName, 'episodes')
    const shows = quote(showMeta.tableName, 'shows')
    const link = quote(tables.showLinkTable, 'show link')
    const episodeId = col(episodeMeta, 'id')
    const documentId = col(episodeMeta, 'documentId')
    const title = col(episodeMeta, 'title')
    const episodeNumber = col(episodeMeta, 'episodeNumber')
    const publishedAt = col(episodeMeta, 'publishedAt')
    const updatedAt = col(episodeMeta, 'updatedAt')
    const showId = col(showMeta, 'id')
    const showDocumentId = col(showMeta, 'documentId')
    const showTitle = col(showMeta, 'title')
    const linkEpisode = quote(tables.showEpisodeCol, 'show episode column')
    const linkShow = quote(tables.showCol, 'show column')

    const knex = strapi.db.connection
    const countSql = `
      SELECT COUNT(*) AS total FROM (
        SELECT ${documentId}
        FROM ${episodes}
        GROUP BY ${documentId}
        HAVING SUM(${publishedAt} IS NOT NULL) = 0
      ) drafts
    `
    const listSql = `
      SELECT
        e.${documentId} AS documentId,
        e.${title} AS title,
        e.${episodeNumber} AS episodeNumber,
        sh.${showDocumentId} AS showDocumentId,
        sh.${showTitle} AS showTitle
      FROM ${episodes} e
      INNER JOIN (
        SELECT ${documentId} AS document_id, MAX(${episodeId}) AS id
        FROM ${episodes}
        GROUP BY ${documentId}
        HAVING SUM(${publishedAt} IS NOT NULL) = 0
      ) draft ON draft.id = e.${episodeId}
      LEFT JOIN ${link} sl ON sl.${linkEpisode} = e.${episodeId}
      LEFT JOIN ${shows} sh ON sh.${showId} = sl.${linkShow}
      ORDER BY e.${updatedAt} DESC
      LIMIT ${limit}
    `

    const countResult = await knex.raw(countSql)
    const countRows = Array.isArray(countResult?.[0]) ? countResult[0] : countResult
    const total = Number(countRows?.[0]?.total) || 0

    const listResult = await knex.raw(listSql)
    const listRows = Array.isArray(listResult?.[0]) ? listResult[0] : listResult
    const episodesOut: DraftEpisodePreview[] = (listRows || []).map(
      (row: {
        documentId?: string
        title?: string | null
        episodeNumber?: number | null
        showDocumentId?: string | null
        showTitle?: string | null
      }) => ({
        documentId: String(row.documentId || ''),
        title: String(row.title || '').trim() || 'Episode',
        episodeNumber: row.episodeNumber == null ? null : Number(row.episodeNumber),
        showDocumentId: row.showDocumentId ? String(row.showDocumentId) : null,
        showTitle: row.showTitle ? String(row.showTitle) : null,
      }),
    ).filter((row: DraftEpisodePreview) => row.documentId)

    return { total, episodes: episodesOut }
  },

  /**
   * Publish draft episodes for every show that is live on the public site.
   * Paginates through all published shows (not capped at 200). Re-invoke until
   * `published` is 0 when catalogues are larger than `maxPublish`.
   */
  async publishAllDraftEpisodes(options?: {
    maxPublish?: number
    dryRun?: boolean
    requireLiveShow?: boolean
  }) {
    const budget = Math.max(
      1,
      Math.min(
        options?.maxPublish ?? 25_000,
        500_000,
      ),
    )
    const requireLiveShow = options?.requireLiveShow !== false
    const dryRun = Boolean(options?.dryRun)
    let published = 0
    const perShowMap = new Map<string, number>()
    let publishErrors = 0

    // Same true-draft definition as listDraftEpisodes (SQL), optionally limited to live shows.
    const candidates = await listTrueDraftEpisodesForPublish(strapi, {
      limit: budget,
      requireLiveShow,
    })

    for (const row of candidates) {
      if (published >= budget) break
      if (dryRun) {
        published += 1
        if (row.showDocumentId) {
          perShowMap.set(row.showDocumentId, (perShowMap.get(row.showDocumentId) || 0) + 1)
        }
        continue
      }
      try {
        await strapi.documents('api::show-episode.show-episode').publish({
          documentId: row.documentId,
        })
        published += 1
        if (row.showDocumentId) {
          perShowMap.set(row.showDocumentId, (perShowMap.get(row.showDocumentId) || 0) + 1)
        }
      } catch (error) {
        publishErrors += 1
        const message = error instanceof Error ? error.message : 'unknown'
        strapi.log.warn(`Could not publish episode ${row.documentId}: ${message}`)
      }
    }

    const perShow = [...perShowMap.entries()].map(([showDocumentId, count]) => ({
      showDocumentId,
      published: count,
    }))

    const debug = {
      fixVersion: 'sql-true-drafts-v1',
      budget,
      published,
      candidateCount: candidates.length,
      showsTouched: perShow.length,
      publishErrors,
      sampleCandidates: candidates.slice(0, 5),
      dryRun,
      requireLiveShow,
    }

    // #region agent log
    fetch('http://127.0.0.1:7942/ingest/62e9c20b-80f7-427e-9c94-2f7fa55442a7',{method:'POST',headers:{'Content-Type':'application/json','X-Debug-Session-Id':'de98c3'},body:JSON.stringify({sessionId:'de98c3',runId:'post-fix',hypothesisId:'F-G-H',location:'youtube-sync.ts:publishAllDraftEpisodes',message:'publishAllDraftEpisodes summary',data:debug,timestamp:Date.now()})}).catch(()=>{});
    try {
      const fs = require('fs') as typeof import('fs')
      const path = require('path') as typeof import('path')
      const line =
        JSON.stringify({
          sessionId: 'de98c3',
          runId: 'post-fix',
          hypothesisId: 'F-G-H',
          location: 'youtube-sync.ts:publishAllDraftEpisodes:fs',
          message: 'publishAllDraftEpisodes summary',
          data: debug,
          timestamp: Date.now(),
        }) + '\n'
      for (const file of [
        path.resolve(process.cwd(), '.cursor', 'debug-de98c3.log'),
        path.resolve(process.cwd(), '..', '.cursor', 'debug-de98c3.log'),
        path.resolve(process.cwd(), 'debug-de98c3.log'),
      ]) {
        try {
          fs.appendFileSync(file, line)
          break
        } catch {
          /* try next */
        }
      }
    } catch {
      /* ignore */
    }
    // #endregion

    return {
      published,
      showsTouched: perShow.length,
      perShow,
      truncated: published >= budget || candidates.length >= budget,
      dryRun,
      debug,
    }
  },

  async publishDraftEpisodesForAllLiveShows(options?: { maxPublish?: number }) {
    return this.publishAllDraftEpisodes({
      maxPublish: options?.maxPublish,
      requireLiveShow: true,
    })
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

    if (reason === 'schedule') {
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
    }

    return results
  },
})
