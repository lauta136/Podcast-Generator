import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { api, refreshSession } from '../api/client'
import { findNextPart } from '../lib/seasons'
import { canRecover, mediaSessionAvailable, metadataFor, positionFor, SKIP_SECONDS } from './mediaSession'
import { PlayerContext, UP_NEXT_SECONDS, type LoadedEpisode, type Player, type UpNext } from './usePlayer'

const SAVE_EVERY_MS = 5000

/**
 * Owns the single <audio> element, so playback survives navigation between pages.
 * Saves the resume position every few seconds while playing, on pause, at the end and when the tab is hidden.
 *
 * Built to keep going on a locked phone: the lock screen shows the episode and its controls (Media Session),
 * an audio request refused because the 15-minute sign-in ran out is retried with a fresh one, and when a season
 * episode ends while the page is hidden, the next part starts right away instead of after the countdown.
 */
export function PlayerProvider({ children, initialRate }: { children: ReactNode; initialRate: number }) {
  const audio = useRef<HTMLAudioElement>(null)
  const [episode, setEpisode] = useState<LoadedEpisode | null>(null)
  const [playing, setPlaying] = useState(false)
  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [rate, setRateState] = useState(initialRate)
  const [volume, setVolumeState] = useState(1)
  const pendingSeek = useRef<number | null>(null)
  const playWhenLoaded = useRef(false)
  const lastSaved = useRef<{ id: string; at: number } | null>(null)
  const [upNext, setUpNext] = useState<UpNext | null>(null)
  // The current episode for callbacks. Reading it from a ref keeps load/save stable: if they changed with every
  // episode, a page still showing the previous episode would re-run its "load my episode" effect and switch back.
  const episodeRef = useRef<LoadedEpisode | null>(null)
  const [lastAdvance, setLastAdvance] = useState<{ from: string; to: string } | null>(null)
  // Whether audio was playing, for resuming after a failed request (the error itself may pause the element).
  const wasPlaying = useRef(false)
  const lastRecovery = useRef<number | null>(null)

  // Preferences arrive after the first render: adopt their speed (React's "adjust state on prop change" pattern).
  const [seenInitialRate, setSeenInitialRate] = useState(initialRate)
  if (initialRate !== seenInitialRate) {
    setSeenInitialRate(initialRate)
    setRateState(initialRate)
  }

  useEffect(() => {
    if (audio.current) audio.current.playbackRate = rate
  }, [rate])

  const save = useCallback((completed = false, keepalive = false) => {
    const el = audio.current
    const id = episodeRef.current?.id
    if (!el || !id || !Number.isFinite(el.currentTime)) return
    const at = Math.round(el.currentTime * 10) / 10
    if (!completed && lastSaved.current?.id === id && lastSaved.current.at === at) return
    lastSaved.current = { id, at }
    if (keepalive) {
      // The page may be going away: a keepalive request outlives it.
      void fetch(`/api/episodes/${id}/progress`, {
        method: 'PUT',
        keepalive: true,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ positionSec: at, completed }),
      }).catch(() => undefined)
    } else {
      api.saveProgress(id, at, completed).catch(() => undefined) // best effort; the next save retries
    }
  }, [])

  useEffect(() => {
    if (!playing) return
    const timer = setInterval(() => save(), SAVE_EVERY_MS)
    return () => clearInterval(timer)
  }, [playing, save])

  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') save(false, true)
    }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', onHide)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', onHide)
    }
  }, [save])

  const switchTo = useCallback((next: LoadedEpisode, startAt: number, autoplay: boolean) => {
    const el = audio.current
    if (!el) return
    if (episodeRef.current?.id === next.id) return
    if (episodeRef.current) save()
    playWhenLoaded.current = autoplay
    setUpNext(null)
    episodeRef.current = next
    setEpisode(next)
    setCurrentTime(startAt)
    setDuration(0)
    pendingSeek.current = startAt
    el.src = api.audioUrl(next.id)
    el.load()
  }, [save])

  const load = useCallback((next: LoadedEpisode, startAt: number) => switchTo(next, startAt, false), [switchTo])

  /** Plays a season's next part, from where the listener left it unless they finished it. */
  const startPart = useCallback(
    async (part: { id: string; title: string; order: number; seasonId: string; from: string }) => {
      const progress = await api.getProgress(part.id).catch(() => null)
      const startAt = progress && !progress.completed ? progress.positionSec : 0
      switchTo({ id: part.id, title: part.title, seasonId: part.seasonId, seasonOrder: part.order }, startAt, true)
      setLastAdvance({ from: part.from, to: part.id })
    },
    [switchTo],
  )

  /**
   * A season episode ended: look up the next part. On screen, offer it with a countdown. With the page hidden
   * (phone locked, another app open), timers are slowed or stopped and nobody can see a countdown, so start it now.
   */
  const offerNextPart = useCallback(async (ended: LoadedEpisode) => {
    if (!ended.seasonId || !ended.seasonOrder) return
    const seasonId = ended.seasonId
    try {
      const next = findNextPart(await api.getSeason(seasonId), ended.seasonOrder)
      if (!next) return
      if (next.kind === 'ready' && document.visibilityState === 'hidden') {
        await startPart({ id: next.id, title: next.title, order: next.order, seasonId, from: ended.id })
        return
      }
      setUpNext(
        next.kind === 'ready'
          ? { kind: 'countdown', from: ended.id, seasonId, id: next.id, title: next.title, order: next.order, secondsLeft: UP_NEXT_SECONDS }
          : { kind: 'not-ready', from: ended.id, seasonId, title: next.title, order: next.order },
      )
    } catch {
      // offline or signed out: no offer, nothing else breaks
    }
  }, [startPart])

  const playUpNext = useCallback(async () => {
    if (upNext?.kind !== 'countdown') return
    const { id, title, order, seasonId, from } = upNext
    setUpNext(null)
    await startPart({ id, title, order, seasonId, from })
  }, [upNext, startPart])

  const cancelUpNext = useCallback(() => setUpNext(null), [])

  // The countdown: one tick per second, then the next part starts.
  useEffect(() => {
    if (upNext?.kind !== 'countdown') return
    const timer = setTimeout(() => {
      if (upNext.secondsLeft <= 1) void playUpNext()
      else setUpNext((u) => (u?.kind === 'countdown' ? { ...u, secondsLeft: u.secondsLeft - 1 } : u))
    }, 1000)
    return () => clearTimeout(timer)
  }, [upNext, playUpNext])

  const toggle = useCallback(() => {
    const el = audio.current
    if (!el || !episode) return
    if (el.paused) void el.play().catch(() => setPlaying(false))
    else el.pause()
  }, [episode])

  const seek = useCallback((seconds: number) => {
    const el = audio.current
    if (!el) return
    const max = Number.isFinite(el.duration) ? el.duration : seconds
    el.currentTime = Math.min(Math.max(0, seconds), max)
    setCurrentTime(el.currentTime)
  }, [])

  const skip = useCallback((delta: number) => seek((audio.current?.currentTime ?? 0) + delta), [seek])

  const setRate = useCallback((r: number) => setRateState(r), [])

  /**
   * The audio request failed. The likely cause on a phone: it was locked for over 15 minutes, the timer that renews
   * the sign-in was paused, and the next piece of audio was refused with 401. The <audio> element can't say why, so
   * renew the sign-in and load the same episode again at the same second. At most once per 30 seconds, so a file
   * that is really gone doesn't loop.
   */
  const recover = useCallback(async () => {
    const el = audio.current
    const ep = episodeRef.current
    if (!el || !ep || !canRecover(lastRecovery.current, Date.now())) return
    lastRecovery.current = Date.now()
    const at = pendingSeek.current ?? el.currentTime
    const resume = wasPlaying.current || playWhenLoaded.current
    if (!(await refreshSession())) return // signed out for good: the next API call brings back the sign-in screen
    if (episodeRef.current?.id !== ep.id) return // the listener moved on meanwhile
    pendingSeek.current = at
    playWhenLoaded.current = resume
    el.src = api.audioUrl(ep.id)
    el.load()
  }, [])

  // ---------- Lock screen, Control Center, headphones and car controls (Media Session) ----------

  const updatePosition = useCallback(() => {
    const el = audio.current
    if (!el || !mediaSessionAvailable() || !navigator.mediaSession.setPositionState) return
    const state = positionFor(el.duration, el.currentTime, el.playbackRate)
    try {
      if (state) navigator.mediaSession.setPositionState(state)
    } catch {
      // an old browser rejecting a value: the lock screen just shows no progress bar
    }
  }, [])

  useEffect(() => {
    if (!mediaSessionAvailable()) return
    navigator.mediaSession.metadata = episode ? new MediaMetadata(metadataFor(episode)) : null
  }, [episode])

  useEffect(() => {
    if (!mediaSessionAvailable()) return
    const session = navigator.mediaSession
    const actions: [MediaSessionAction, MediaSessionActionHandler][] = [
      ['play', () => void audio.current?.play().catch(() => undefined)],
      ['pause', () => audio.current?.pause()],
      ['seekbackward', (d) => skip(-(d.seekOffset ?? SKIP_SECONDS))],
      ['seekforward', (d) => skip(d.seekOffset ?? SKIP_SECONDS)],
      ['seekto', (d) => d.seekTime !== undefined && seek(d.seekTime)],
    ]
    for (const [action, handler] of actions) {
      try {
        session.setActionHandler(action, handler)
      } catch {
        // this browser doesn't offer that button
      }
    }
    return () => {
      for (const [action] of actions) {
        try {
          session.setActionHandler(action, null)
        } catch {
          // as above
        }
      }
    }
  }, [seek, skip])

  const setVolume = useCallback((v: number) => {
    setVolumeState(v)
    if (audio.current) audio.current.volume = v
  }, [])

  const value = useMemo<Player>(
    () => ({
      episode,
      playing,
      currentTime,
      duration,
      rate,
      volume,
      load,
      toggle,
      seek,
      skip,
      setRate,
      setVolume,
      upNext,
      playUpNext: () => void playUpNext(),
      cancelUpNext,
      lastAdvance,
    }),
    [episode, playing, currentTime, duration, rate, volume, load, toggle, seek, skip, setRate, setVolume, upNext, playUpNext, cancelUpNext, lastAdvance],
  )

  return (
    <PlayerContext.Provider value={value}>
      {children}
      <audio
        ref={audio}
        preload="metadata"
        onLoadedMetadata={(e) => {
          const el = e.currentTarget
          setDuration(el.duration)
          el.playbackRate = rate
          if (pendingSeek.current !== null) {
            // Resuming at the very end would look like "nothing happens"; start over instead.
            el.currentTime = pendingSeek.current < el.duration - 5 ? pendingSeek.current : 0
            setCurrentTime(el.currentTime)
            pendingSeek.current = null
          }
          updatePosition()
          if (playWhenLoaded.current) {
            playWhenLoaded.current = false
            void el.play().catch(() => setPlaying(false)) // the listener already started audio here, so this is allowed
          }
        }}
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
        onSeeked={updatePosition}
        onRateChange={updatePosition}
        onPlay={() => {
          setPlaying(true)
          wasPlaying.current = true
          setUpNext(null) // replaying (or anything else) cancels the offer
          if (mediaSessionAvailable()) navigator.mediaSession.playbackState = 'playing'
          updatePosition()
        }}
        onPause={(e) => {
          setPlaying(false)
          // A pause the browser makes because the request failed comes with an error, or just before one: keep
          // the intent to play so recovery resumes. Network state 3 means "no source", which is the same failure.
          if (!e.currentTarget.error && e.currentTarget.networkState !== 3) wasPlaying.current = false
          if (mediaSessionAvailable()) navigator.mediaSession.playbackState = 'paused'
          save()
        }}
        onError={() => {
          setPlaying(false)
          void recover()
        }}
        onEnded={() => {
          setPlaying(false)
          wasPlaying.current = false
          save(true)
          if (episodeRef.current) void offerNextPart(episodeRef.current)
        }}
      />
    </PlayerContext.Provider>
  )
}
