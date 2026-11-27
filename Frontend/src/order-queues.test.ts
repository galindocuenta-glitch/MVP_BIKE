import { describe, expect, it } from 'vitest'
import {
  isOrderAwaitingAttention,
  isOrderAwaitingDelivery,
  isOrderDelivered,
  isOrderPendingPayment,
} from './order-queues'

describe('order queues', () => {
  it('counts unpaid orders as pending even when fulfillment is in progress', () => {
    const order = { status: 'en_proceso', paymentStatus: 'pending' }

    expect(isOrderPendingPayment(order)).toBe(true)
    expect(isOrderAwaitingDelivery(order)).toBe(false)
  })

  it('moves a paid, undelivered order into the delivery queue', () => {
    const order = { status: 'en_proceso', paymentStatus: 'paid' }

    expect(isOrderPendingPayment(order)).toBe(false)
    expect(isOrderAwaitingDelivery(order)).toBe(true)
  })

  it('excludes cancelled and delivered orders from open queues', () => {
    expect(isOrderAwaitingAttention({ status: 'cancelado', paymentStatus: 'pending' })).toBe(false)
    expect(isOrderAwaitingDelivery({ status: 'entregado', paymentStatus: 'paid' })).toBe(false)
    expect(isOrderDelivered('fulfilled')).toBe(true)
  })
})
