import { describe, expect, it } from 'vitest'
import { canRecover, metadataFor, positionFor, RECOVER_AT_MOST_EVERY_MS } from './mediaSession'

describe('metadataFor', () => {
  it('names the part of a season episode', () => {
    expect(metadataFor({ id: '1', title: 'Blut und Eisen', seasonId: 's', seasonOrder: 2 })).toMatchObject({
      title: 'Blut und Eisen',
      artist: 'Part 2 · Podcast Generator',
    })
  })

  it('shows just the app for a single episode', () => {
    expect(metadataFor({ id: '1', title: 'Der Schwarzwald' }).artist).toBe('Podcast Generator')
  })
})

describe('positionFor', () => {
  it('is null until the length is known', () => {
    expect(positionFor(NaN, 0, 1)).toBeNull()
    expect(positionFor(Infinity, 0, 1)).toBeNull()
    expect(positionFor(0, 0, 1)).toBeNull()
  })

  it('keeps the position inside the episode', () => {
    expect(positionFor(600, 612.4, 1)).toEqual({ duration: 600, position: 600, playbackRate: 1 })
    expect(positionFor(600, -1, 1)).toEqual({ duration: 600, position: 0, playbackRate: 1 })
    expect(positionFor(600, NaN, 1)?.position).toBe(0)
  })

  it('reports the listening speed', () => {
    expect(positionFor(600, 30, 1.25)?.playbackRate).toBe(1.25)
    expect(positionFor(600, 30, 0)?.playbackRate).toBe(1)
  })
})

describe('canRecover', () => {
  it('allows the first retry, then waits before the next one', () => {
    expect(canRecover(null, 1000)).toBe(true)
    expect(canRecover(1000, 1000 + RECOVER_AT_MOST_EVERY_MS - 1)).toBe(false)
    expect(canRecover(1000, 1000 + RECOVER_AT_MOST_EVERY_MS)).toBe(true)
  })
})
