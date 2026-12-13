import { describe, expect, it } from 'vitest'
import { transactionInputSchema, type TransactionInput } from './schemas'

const base: TransactionInput = {
  type: 'savings_contribution',
  date: new Date('2026-12-13T12:00:00.000Z'),
  description: 'Aporte jubilación privada Caja Mutual',
  amountMinor: 565_000,
  currency: 'PYG',
  categoryId: null,
  accountId: null,
  toAccountId: 'acc_jubilacion_caja_mutual',
  toAmountMinor: null,
  cardId: null,
  loanId: null,
  commitmentId: null,
  principalMinor: null,
  interestMinor: null,
  feeMinor: null,
  notes: null,
  status: 'pending',
  entryMethod: 'manual',
  recurringId: null,
  rawTranscript: null,
  confidence: null,
}

describe('aporte a ahorro', () => {
  it('acepta cuenta de origen', () => {
    const result = transactionInputSchema.safeParse({ ...base, accountId: 'acc_itau' })
    expect(result.success).toBe(true)
  })

  it('acepta tarjeta de origen sin cuenta', () => {
    const result = transactionInputSchema.safeParse({ ...base, cardId: 'card_caja_mutual' })
    expect(result.success).toBe(true)
  })

  it('exige cuenta o tarjeta de origen', () => {
    expect(transactionInputSchema.safeParse(base).success).toBe(false)
  })

  it('no permite cuenta y tarjeta a la vez', () => {
    const result = transactionInputSchema.safeParse({
      ...base,
      accountId: 'acc_itau',
      cardId: 'card_caja_mutual',
    })
    expect(result.success).toBe(false)
  })

  it('exige cuenta de destino', () => {
    const result = transactionInputSchema.safeParse({
      ...base,
      cardId: 'card_caja_mutual',
      toAccountId: null,
    })
    expect(result.success).toBe(false)
  })
})
