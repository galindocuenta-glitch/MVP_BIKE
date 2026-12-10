import { describe, expect, it } from 'vitest'
import { isValidAddress } from './address'

describe('isValidAddress', () => {
  it.each([
    'Calle 57 a 46 bis 50',
    'Calle 57A # 46 Bis - 50',
    'Calle 80 # 12-34, Apto 501',
    'cra 7 #45-10 torre 2 apto 301',
    'Cra. 15 No. 93-60',
    'CRA 7 N° 12-34',
    'Calle 45 Sur # 12F-34',
    'Carrera 7 Este # 10-20',
    'Calle 57 46 50',
    'Diagonal 23 # 69 - 60',
    'Transversal 6 # 27-10',
    'Av. Calle 26 # 68-95',
    'Avenida Boyacá # 12-34',
    'Barrio Los Pinos Manzana 3 Casa 5',
    'Mz B Casa 12',
    'Km 5 vía La Calera',
    'Vereda El Salitre, Finca La Esperanza',
  ])('acepta %s', (address) => expect(isValidAddress(address)).toBe(true))

  it.each([
    '', '     ', 'hola mundo', 'asdfasdf', '12345678', 'Calle', 'Calle 57', 'Calle 57 # 46',
    'mi casa es azul', 'correo@gmail.com', 'calle falsa', '3102345678',
    'Calle 80 # 12-34 hola', 'Calle 80 # 12-34, <script>', 'Calle 80 # 12-34567',
    'Calle 80 # 12-34, Carrera 7 # 45-10',
  ])('rechaza "%s"', (address) => expect(isValidAddress(address)).toBe(false))
})
