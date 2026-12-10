import type { LoadedEpisode } from './usePlayer'

/** Seconds the lock-screen and headphone skip buttons move, the same as the player's own buttons. */
export const SKIP_SECONDS = 15

/** A failed audio request is retried with a fresh sign-in at most this often, so a missing file can't loop. */
export const RECOVER_AT_MOST_EVERY_MS = 30_000

export const mediaSessionAvailable = () => typeof navigator !== 'undefined' && 'mediaSession' in navigator

/** What the lock screen, Control Center and car displays show for the episode. */
export function metadataFor(episode: LoadedEpisode): MediaMetadataInit {
  return {
    title: episode.title,
    artist: episode.seasonOrder ? `Part ${episode.seasonOrder} · Podcast Generator` : 'Podcast Generator',
    artwork: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
    ],
  }
}

/**
 * The lock screen's progress bar. Null until the length is known: browsers throw on a position past the duration
 * or a duration that isn't a positive number.
 */
export function positionFor(duration: number, position: number, rate: number): MediaPositionState | null {
  if (!Number.isFinite(duration) || duration <= 0) return null
  const at = Number.isFinite(position) ? position : 0
  return { duration, playbackRate: rate > 0 ? rate : 1, position: Math.min(Math.max(0, at), duration) }
}

/** Whether a failed audio request may be retried now (see {@link RECOVER_AT_MOST_EVERY_MS}). */
export function canRecover(lastAttemptAt: number | null, now: number): boolean {
  return lastAttemptAt === null || now - lastAttemptAt >= RECOVER_AT_MOST_EVERY_MS
}
