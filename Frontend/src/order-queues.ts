export interface OrderQueueItem {
  status: string
  paymentStatus?: string | null
}

const terminalStatuses = new Set(['cancelado', 'cancelled', 'entregado', 'delivered', 'fulfilled'])

function normalizedStatus(status: string): string {
  return status.trim().toLowerCase()
}

export function isOrderPendingPayment(order: OrderQueueItem): boolean {
  return order.paymentStatus?.trim().toLowerCase() === 'pending'
    && !terminalStatuses.has(normalizedStatus(order.status))
}

export function isOrderAwaitingDelivery(order: OrderQueueItem): boolean {
  return order.paymentStatus?.trim().toLowerCase() === 'paid'
    && !terminalStatuses.has(normalizedStatus(order.status))
}

export function isOrderAwaitingAttention(order: OrderQueueItem): boolean {
  return !terminalStatuses.has(normalizedStatus(order.status))
}

export function isOrderDelivered(status: string): boolean {
  return ['entregado', 'delivered', 'fulfilled'].includes(normalizedStatus(status))
}
