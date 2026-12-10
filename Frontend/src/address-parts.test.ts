import { describe, expect, it } from 'vitest'
import { isValidAddress } from './address'
import { composeAddress, EMPTY_ADDRESS, OTHER_ADDRESS, ROAD_TYPES } from './address-parts'

describe('composeAddress', () => {
  it('queda vacía sin datos', () => expect(composeAddress(EMPTY_ADDRESS)).toBe(''))

  it.each(ROAD_TYPES)('arma una dirección válida con %s', (tipo) => {
    const address = composeAddress({ ...EMPTY_ADDRESS, tipo, via: '57A', cruce: '46 Bis', placa: '50', complemento: 'Apto 501' })
    expect(address).toBe(`${tipo} 57A # 46 Bis - 50, Apto 501`)
    expect(isValidAddress(address)).toBe(true)
  })

  it('admite avenidas con nombre y direcciones rurales', () => {
    expect(isValidAddress(composeAddress({ ...EMPTY_ADDRESS, tipo: 'Avenida', via: 'Boyacá', cruce: '12', placa: '34' }))).toBe(true)
    expect(isValidAddress(composeAddress({ ...EMPTY_ADDRESS, tipo: OTHER_ADDRESS, libre: 'Vereda El Salitre' }))).toBe(true)
  })

  it('es inválida si falta un número', () => {
    expect(isValidAddress(composeAddress({ ...EMPTY_ADDRESS, via: '57', cruce: '46' }))).toBe(false)
    expect(isValidAddress(composeAddress({ ...EMPTY_ADDRESS, via: '57', placa: '46' }))).toBe(false)
    expect(isValidAddress(composeAddress({ ...EMPTY_ADDRESS, cruce: '57', placa: '46' }))).toBe(false)
  })
})
