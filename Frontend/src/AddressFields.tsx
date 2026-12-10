import { ADDRESS_ERROR } from './address'
import { OTHER_ADDRESS, ROAD_TYPES, composeAddress, type AddressParts } from './address-parts'

interface AddressFieldsProps {
  value: AddressParts
  onChange: (value: AddressParts) => void
  onLeave: () => void
  showError: boolean
  inputClassName: string
  errorClassName: string
}

export function AddressFields({ value, onChange, onLeave, showError, inputClassName, errorClassName }: AddressFieldsProps) {
  const set = (changes: Partial<AddressParts>) => onChange({ ...value, ...changes })
  const className = `${inputClassName} min-w-0 ${showError ? errorClassName : ''}`
  const numberClassName = `${className} text-center`
  const a11y = { 'aria-invalid': showError, 'aria-describedby': showError ? 'checkout-address-error' : undefined }
  const isOther = value.tipo === OTHER_ADDRESS
  const preview = composeAddress(value)

  return (
    <div
      role="group"
      aria-labelledby="checkout-address-label"
      onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget)) onLeave() }}
    >
      <span id="checkout-address-label" className="block text-xs font-bold text-gray-500 mb-1 uppercase tracking-wider">Dirección de entrega *</span>
      <div className="space-y-2">
        <select className={inputClassName} value={value.tipo} onChange={e => set({ tipo: e.target.value })} aria-label="Tipo de vía">
          {ROAD_TYPES.map(type => <option key={type} value={type}>{type}</option>)}
          <option value={OTHER_ADDRESS}>Otra (vereda, manzana, kilómetro...)</option>
        </select>

        {isOther ? (
          <input className={className} {...a11y} value={value.libre} maxLength={240} onChange={e => set({ libre: e.target.value })} aria-label="Dirección" placeholder="Vereda El Salitre, Finca La Esperanza" />
        ) : (
          <>
            <div className="grid grid-cols-[1fr_auto_1fr_auto_1fr] items-center gap-2">
              <input className={numberClassName} {...a11y} value={value.via} maxLength={40} onChange={e => set({ via: e.target.value })} aria-label="Número o nombre de la vía" placeholder="57A" />
              <span className="font-bold text-gray-500" aria-hidden="true">#</span>
              <input className={numberClassName} {...a11y} value={value.cruce} maxLength={15} onChange={e => set({ cruce: e.target.value })} aria-label="Número del cruce" placeholder="46 Bis" />
              <span className="font-bold text-gray-500" aria-hidden="true">-</span>
              <input className={numberClassName} {...a11y} value={value.placa} inputMode="numeric" maxLength={3} onChange={e => set({ placa: e.target.value.replace(/\D/g, '') })} aria-label="Número de la placa" placeholder="50" />
            </div>
            <input className={className} {...a11y} value={value.complemento} maxLength={100} onChange={e => set({ complemento: e.target.value })} aria-label="Complemento de la dirección (opcional)" placeholder="Apto, torre, barrio (opcional)" />
          </>
        )}
      </div>
      {showError
        ? <p id="checkout-address-error" className="text-xs text-red-500 font-semibold mt-1">{ADDRESS_ERROR}</p>
        : preview && !isOther && <p className="text-xs text-gray-500 mt-1">Entregaremos en: <strong>{preview}</strong></p>}
    </div>
  )
}
