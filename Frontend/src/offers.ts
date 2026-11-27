export function isOfferExpired(validUntil: string | null, today: string): boolean {
  return validUntil !== null && validUntil < today
}
