export const ROAD_TYPES = ['Calle', 'Carrera', 'Avenida', 'Avenida Calle', 'Avenida Carrera', 'Diagonal', 'Transversal', 'Circular', 'Autopista']
export const OTHER_ADDRESS = 'otra'

export interface AddressParts {
  tipo: string
  via: string
  cruce: string
  placa: string
  complemento: string
  libre: string
}

export const EMPTY_ADDRESS: AddressParts = { tipo: 'Calle', via: '', cruce: '', placa: '', complemento: '', libre: '' }

export function composeAddress(parts: AddressParts): string {
  if (parts.tipo === OTHER_ADDRESS) return parts.libre.trim()
  const [via, cruce, placa, complemento] = [parts.via, parts.cruce, parts.placa, parts.complemento].map(p => p.trim())
  if (!via && !cruce && !placa && !complemento) return ''
  return `${parts.tipo} ${via} # ${cruce} - ${placa}${complemento ? `, ${complemento}` : ''}`
}
