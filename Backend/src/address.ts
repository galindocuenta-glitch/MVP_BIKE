// Validación de direcciones colombianas.
// Este archivo está duplicado en Frontend/src y Backend/src: mantener ambos iguales.

export const ADDRESS_ERROR = 'Ingresa una dirección válida. Ej: Calle 57A # 46 Bis - 50, Apto 501'

const ROAD = '(?:(?:avenida|ave|av)[.]? (?:calle|carrera)|calle|cll|cl|carrera|cra|kra|kr|cr|avenida|ave|av|ac|ak|diagonal|diag|dg|transversal|transv|tv|circular|circunvalar|autopista|aut)\\.?'
const CARDINAL = '(?:sur|norte|este|oeste|occidente|oriente)'
const NUMBER = `\\d{1,3}(?:\\s?[a-h]\\b|\\s?[a-z](?=\\s*[#-]))?(?:\\s?bis(?:\\s?[a-h]\\b)?)?(?:\\s${CARDINAL}\\b)?`
const PLATE = `${NUMBER}\\s*[-\\s]\\s*\\d{1,3}(?!\\d)(?:\\s${CARDINAL}\\b)?`
const COMPLEMENT_WORD = '(?:apartamento|apto|apt|ap|casa|cs|torre|to|bloque|blq|bl|interior|int|piso|oficina|of|local|lc|barrio|br|conjunto|conj|edificio|edif|ed|unidad|urbanizacion|urb|etapa|manzana|mz|lote|lt|bodega|sector|portal)'
const COMPLEMENT = `(?:\\s*,\\s*[a-z0-9].*|\\s+${COMPLEMENT_WORD}\\b.*)?`

const PATTERNS = [
  // Calle 57A # 46 Bis - 50 (el # es opcional)
  new RegExp(`^${ROAD}\\s*${NUMBER}\\s*[#\\s]\\s*${PLATE}${COMPLEMENT}$`),
  // Avenida El Dorado # 68-95
  new RegExp(`^(?:avenida|ave|av|autopista|aut)\\.?\\s+[a-z][a-z .]{2,40}#\\s*${PLATE}${COMPLEMENT}$`),
  // Barrio Los Pinos Manzana 3 Casa 5
  /^(?:(?:barrio|br|urbanizacion|urb|conjunto|conj)\.?\s+[a-z][a-z0-9 ]{2,40}[,\s]\s*)?(?:manzana|mz)\.?\s*[a-z0-9]{1,3}[,\s]\s*(?:casa|cs|lote|lt)\.?\s*#?\s*\d{1,3}[a-z]?\b.*$/,
  // Kilómetro 5 vía La Calera
  /^(?:kilometro|km)\.?\s*\d{1,3}(?:[.,]\d{1,2})?\s*,?\s*(?:via|autopista|carretera)\s+(?:(?:a|al|el|la|los|las|san|santa) )*[a-z]{3,}.*$/,
  // Vereda El Salitre, Finca La Esperanza
  /^(?:vereda|corregimiento|finca|hacienda|parcela)\s+(?:(?:el|la|los|las|san|santa)\s+)?[a-z]{3,}.*$/,
]

const EXTRA_ROAD = new RegExp(`\\b${ROAD}\\s*\\d{1,3}`, 'g')

export function isValidAddress(value: string): boolean {
  const address = value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[–—]/g, '-')
    .replace(/\b(?:numero|num|nro|no|n)\b\.?\s*[°º]?\s*(?=\d)/g, '#')
    .replace(/\s+/g, ' ')
    .trim()

  if (address.length < 8 || address.length > 240) return false
  if (!/^[a-z0-9 #.,()/-]+$/.test(address)) return false
  if (/([a-z])\1{3,}/.test(address)) return false
  // Solo se admite una dirección por pedido.
  if (!/^(?:km|kilometro|vereda|corregimiento|finca|hacienda|parcela)/.test(address)
    && (address.match(EXTRA_ROAD) ?? []).length > 1) return false
  return PATTERNS.some((pattern) => pattern.test(address))
}
