import * as React from 'react'
import { beforeEach, describe, expect, it } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import { Dialog } from './dialog'

function Harness() {
  const [detail, setDetail] = React.useState(true)
  const [confirm, setConfirm] = React.useState(true)
  return (
    <div>
      <Dialog open={detail} onOpenChange={setDetail} title="Detalle">
        detalle
      </Dialog>
      <Dialog open={confirm} onOpenChange={setConfirm} title="Confirmar">
        confirmar
      </Dialog>
      <button type="button" onClick={() => setConfirm(false)}>
        Cerrar confirmación
      </button>
      <button
        type="button"
        onClick={() => {
          setConfirm(false)
          setDetail(false)
        }}
      >
        Cerrar ambos
      </button>
    </div>
  )
}

describe('Dialog scroll lock', () => {
  beforeEach(() => {
    document.body.style.overflow = ''
  })

  it('libera el scroll al cerrar dos diálogos en el mismo render', () => {
    render(<Harness />)
    expect(document.body.style.overflow).toBe('hidden')

    fireEvent.click(screen.getByText('Cerrar ambos'))

    expect(screen.queryByText('confirmar')).not.toBeInTheDocument()
    expect(screen.queryByText('detalle')).not.toBeInTheDocument()
    expect(document.body.style.overflow).toBe('')
  })

  it('mantiene el scroll bloqueado mientras quede un diálogo abierto', () => {
    render(<Harness />)

    fireEvent.click(screen.getByText('Cerrar confirmación'))

    expect(screen.queryByText('confirmar')).not.toBeInTheDocument()
    expect(document.body.style.overflow).toBe('hidden')
  })
})
