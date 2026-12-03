import { jsPDF } from 'jspdf'

export type ReportCell = string | number | null | undefined

export interface ReportSection {
  heading?: string
  /** Pares etiqueta/valor que se muestran como resumen antes de la tabla. */
  summary?: [string, ReportCell][]
  headers?: string[]
  rows?: ReportCell[][]
  emptyMessage?: string
}

export interface ReportPdfOptions {
  title: string
  subtitle?: string
  filename: string
  sections: ReportSection[]
  orientation?: 'portrait' | 'landscape'
}

const BRAND = { r: 13, g: 92, b: 58 }
const BRAND_LIGHT = { r: 236, g: 247, b: 241 }
const TEXT = { r: 26, g: 26, b: 26 }
const MUTED = { r: 100, g: 116, b: 139 }
const BORDER = { r: 226, g: 232, b: 240 }

const formatCell = (value: ReportCell) => {
  if (value === null || value === undefined) return ''
  if (typeof value === 'number') return value.toLocaleString('es-CO')
  return value
}

/** Genera y descarga un PDF de informe con identidad BS Bike Store. */
export function downloadReportPdf({ title, subtitle, filename, sections, orientation = 'landscape' }: ReportPdfOptions): void {
  const pdf = new jsPDF({ unit: 'mm', format: 'a4', orientation })
  const pageWidth = pdf.internal.pageSize.getWidth()
  const pageHeight = pdf.internal.pageSize.getHeight()
  const margin = 14
  const contentWidth = pageWidth - margin * 2
  const bottomLimit = pageHeight - 16
  let y = 0

  const setColor = (color: { r: number; g: number; b: number }) => pdf.setTextColor(color.r, color.g, color.b)

  const drawPageHeader = (first: boolean) => {
    pdf.setFillColor(BRAND.r, BRAND.g, BRAND.b)
    pdf.rect(0, 0, pageWidth, first ? 30 : 14, 'F')
    pdf.setFillColor(0, 230, 118)
    pdf.rect(0, first ? 30 : 14, pageWidth, 1.2, 'F')
    pdf.setTextColor(255, 255, 255)
    if (first) {
      pdf.setFont('helvetica', 'bold')
      pdf.setFontSize(9)
      pdf.text('BS BIKE STORE', margin, 10)
      pdf.setFontSize(17)
      pdf.text(title, margin, 20)
      pdf.setFont('helvetica', 'normal')
      pdf.setFontSize(9)
      const generated = `Generado el ${new Date().toLocaleString('es-CO', { dateStyle: 'long', timeStyle: 'short' })}`
      pdf.text(subtitle ? `${subtitle} · ${generated}` : generated, margin, 26)
      y = 40
    } else {
      pdf.setFont('helvetica', 'bold')
      pdf.setFontSize(10)
      pdf.text(`BS Bike Store · ${title}`, margin, 9)
      y = 22
    }
  }

  const ensureSpace = (needed: number) => {
    if (y + needed <= bottomLimit) return false
    pdf.addPage()
    drawPageHeader(false)
    return true
  }

  drawPageHeader(true)

  sections.forEach((section) => {
    if (section.heading) {
      ensureSpace(16)
      pdf.setFont('helvetica', 'bold')
      pdf.setFontSize(11)
      setColor(BRAND)
      pdf.text(section.heading.toUpperCase(), margin, y)
      pdf.setDrawColor(BRAND.r, BRAND.g, BRAND.b)
      pdf.setLineWidth(0.5)
      pdf.line(margin, y + 1.8, margin + 18, y + 1.8)
      y += 7
    }

    if (section.summary?.length) {
      const columns = Math.min(4, section.summary.length)
      const boxWidth = (contentWidth - (columns - 1) * 4) / columns
      const boxHeight = 16
      section.summary.forEach(([label, value], index) => {
        const column = index % columns
        if (column === 0) ensureSpace(boxHeight + 4)
        const x = margin + column * (boxWidth + 4)
        pdf.setFillColor(BRAND_LIGHT.r, BRAND_LIGHT.g, BRAND_LIGHT.b)
        pdf.roundedRect(x, y, boxWidth, boxHeight, 2, 2, 'F')
        pdf.setFont('helvetica', 'normal')
        pdf.setFontSize(8.5)
        setColor(MUTED)
        pdf.text(label.toUpperCase(), x + 3, y + 5.5, { maxWidth: boxWidth - 6 })
        pdf.setFont('helvetica', 'bold')
        pdf.setFontSize(12)
        setColor(BRAND)
        pdf.text(formatCell(value), x + 3, y + 12.5, { maxWidth: boxWidth - 6 })
        if (column === columns - 1 || index === section.summary!.length - 1) y += boxHeight + 4
      })
      y += 2
    }

    if (section.headers?.length) {
      const headers = section.headers
      const rows = section.rows ?? []
      const fontSize = 9
      const lineHeight = 4
      const padding = 2.4

      // Ancho de columna proporcional al contenido más largo (con límites).
      const weights = headers.map((header, columnIndex) => {
        const longest = Math.max(header.length, ...rows.map((row) => formatCell(row[columnIndex]).length))
        return Math.min(42, Math.max(6, longest))
      })
      const totalWeight = weights.reduce((sum, weight) => sum + weight, 0)
      const widths = weights.map((weight) => (weight / totalWeight) * contentWidth)

      const drawHeaderRow = () => {
        pdf.setFont('helvetica', 'bold')
        pdf.setFontSize(fontSize)
        const lines = headers.map((header, i) => pdf.splitTextToSize(header, widths[i] - padding * 2) as string[])
        const height = Math.max(...lines.map((l) => l.length)) * lineHeight + padding * 2
        ensureSpace(height + lineHeight * 2)
        pdf.setFillColor(BRAND.r, BRAND.g, BRAND.b)
        pdf.rect(margin, y, contentWidth, height, 'F')
        pdf.setTextColor(255, 255, 255)
        let x = margin
        lines.forEach((cellLines, i) => {
          pdf.text(cellLines, x + padding, y + padding + lineHeight - 0.8)
          x += widths[i]
        })
        y += height
      }

      drawHeaderRow()

      if (!rows.length) {
        pdf.setFont('helvetica', 'italic')
        pdf.setFontSize(fontSize)
        setColor(MUTED)
        pdf.text(section.emptyMessage ?? 'Sin registros para mostrar.', margin + padding, y + 6)
        y += 10
      }

      rows.forEach((row, rowIndex) => {
        pdf.setFont('helvetica', 'normal')
        pdf.setFontSize(fontSize)
        const lines = headers.map((_, i) => pdf.splitTextToSize(formatCell(row[i]), widths[i] - padding * 2) as string[])
        const height = Math.max(...lines.map((l) => l.length)) * lineHeight + padding * 2
        if (ensureSpace(height)) drawHeaderRow()
        pdf.setFont('helvetica', 'normal')
        pdf.setFontSize(fontSize)
        if (rowIndex % 2 === 1) {
          pdf.setFillColor(248, 250, 249)
          pdf.rect(margin, y, contentWidth, height, 'F')
        }
        pdf.setDrawColor(BORDER.r, BORDER.g, BORDER.b)
        pdf.setLineWidth(0.2)
        pdf.line(margin, y + height, margin + contentWidth, y + height)
        setColor(TEXT)
        let x = margin
        lines.forEach((cellLines, i) => {
          pdf.text(cellLines, x + padding, y + padding + lineHeight - 0.8)
          x += widths[i]
        })
        y += height
      })
      y += 8
    }
  })

  const pages = pdf.getNumberOfPages()
  for (let page = 1; page <= pages; page++) {
    pdf.setPage(page)
    pdf.setFont('helvetica', 'normal')
    pdf.setFontSize(8)
    setColor(MUTED)
    pdf.text('BS Bike Store · Informe administrativo', margin, pageHeight - 7)
    pdf.text(`Página ${page} de ${pages}`, pageWidth - margin, pageHeight - 7, { align: 'right' })
  }

  pdf.save(filename.endsWith('.pdf') ? filename : `${filename}.pdf`)
}
