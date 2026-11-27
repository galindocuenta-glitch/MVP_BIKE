import { describe, expect, it } from 'vitest'
import { isOfferExpired } from './offers'

describe('isOfferExpired', () => {
  it('expires the offer after its valid-through date', () => {
    expect(isOfferExpired('2026-11-26', '2026-11-27')).toBe(true)
  })

  it('keeps the offer valid through its end date', () => {
    expect(isOfferExpired('2026-11-27', '2026-11-27')).toBe(false)
  })

  it('does not expire an offer without an end date', () => {
    expect(isOfferExpired(null, '2026-11-27')).toBe(false)
  })
})
