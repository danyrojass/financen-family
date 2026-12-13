import { describe, expect, it } from 'vitest'
import {
  availableMoneyBase,
  computeAccountBalances,
  computeBudgetProgress,
  computeCardStates,
  cardStatementRange,
  computeCategoryBreakdown,
  computeLoanStates,
  computeLiquidity,
  computeMonthSummary,
  computeMonthlyObligations,
  computeMonthlySeries,
  computeUpcoming,
  nextOccurrence,
} from '@/domain/ledger'
import type { Budget, Loan } from '@/domain/models'
import { makeAccount, makeCard, makeCategory, makeTransaction } from '@/test/fixtures'

const ctx = { baseCurrency: 'PYG' as const, fxRates: { USD: 7500 } }

describe('saldos de cuentas', () => {
  it('reconstruye saldos desde los movimientos', () => {
    const bank = makeAccount({ id: 'bank', initialBalanceMinor: 1_000_000 })
    const cash = makeAccount({ id: 'cash', type: 'cash' })
    const savings = makeAccount({ id: 'savings', type: 'savings', initialBalanceMinor: 500_000 })

    const transactions = [
      makeTransaction({ type: 'income', accountId: 'bank', amountMinor: 2_000_000 }),
      makeTransaction({ type: 'transfer', accountId: 'bank', toAccountId: 'cash', amountMinor: 500_000 }),
      makeTransaction({ type: 'expense', accountId: 'cash', amountMinor: 180_000 }),
      makeTransaction({ type: 'savings_contribution', accountId: 'bank', toAccountId: 'savings', amountMinor: 100_000 }),
    ]

    const balances = computeAccountBalances([bank, cash, savings], transactions, ctx)
    const byId = new Map(balances.map((balance) => [balance.account.id, balance]))

    expect(byId.get('bank')?.currentMinor).toBe(1_000_000 + 2_000_000 - 500_000 - 100_000)
    expect(byId.get('cash')?.currentMinor).toBe(320_000)
    expect(byId.get('savings')?.currentMinor).toBe(600_000)
  })

  it('ignora movimientos pendientes y eliminados', () => {
    const cash = makeAccount({ id: 'cash', type: 'cash' })
    const transactions = [
      makeTransaction({ type: 'expense', accountId: 'cash', amountMinor: 10_000, status: 'pending' }),
      makeTransaction({ type: 'expense', accountId: 'cash', amountMinor: 20_000, deletedAt: new Date() }),
    ]
    const balances = computeAccountBalances([cash], transactions, ctx)
    expect(balances[0]?.currentMinor).toBe(0)
  })

  it('toma el saldo conciliado como ancla y no reaplica movimientos anteriores', () => {
    const anchor = new Date('2026-11-16T23:59:59.999Z')
    const bank = makeAccount({ id: 'bank', initialBalanceMinor: 742_299, balanceAsOf: anchor })
    const other = makeAccount({ id: 'other', initialBalanceMinor: 100_000 })

    const transactions = [
      // Antes del ancla: ya incluido en el saldo conciliado.
      makeTransaction({
        type: 'income',
        accountId: 'bank',
        amountMinor: 2_983_712,
        date: new Date('2026-11-16T12:00:00.000Z'),
      }),
      // Despues del ancla: si cuenta.
      makeTransaction({
        type: 'expense',
        accountId: 'bank',
        amountMinor: 100_000,
        date: new Date('2026-11-17T12:00:00.000Z'),
      }),
      // Cuenta sin ancla: todos sus movimientos cuentan.
      makeTransaction({
        type: 'expense',
        accountId: 'other',
        amountMinor: 25_000,
        date: new Date('2026-11-16T12:00:00.000Z'),
      }),
    ]

    const balances = computeAccountBalances([bank, other], transactions, ctx)
    const byId = new Map(balances.map((balance) => [balance.account.id, balance]))

    expect(byId.get('bank')?.currentMinor).toBe(742_299 - 100_000)
    expect(byId.get('bank')?.deltaMinor).toBe(-100_000)
    expect(byId.get('other')?.currentMinor).toBe(75_000)
  })

  it('separa dinero disponible de ahorros y aplica conversion', () => {
    const pyg = makeAccount({ id: 'pyg', initialBalanceMinor: 1_000_000 })
    const usd = makeAccount({
      id: 'usd',
      currency: 'USD',
      initialBalanceMinor: 10_000,
      includeInAvailable: false,
    })
    const savings = makeAccount({ id: 'save', type: 'savings', initialBalanceMinor: 500_000 })
    const balances = computeAccountBalances([pyg, usd, savings], [], ctx)
    const result = availableMoneyBase(balances)
    expect(result.availableMinor).toBe(1_000_000)
    expect(result.savingsMinor).toBe(500_000)
    expect(result.rateMissing).toBe(false)
  })

  it('separa bancos, efectivo, billeteras, ahorros e inversiones', () => {
    const accounts = [
      makeAccount({ id: 'bank', type: 'bank', initialBalanceMinor: 800_000 }),
      makeAccount({ id: 'cash', type: 'cash', initialBalanceMinor: 200_000 }),
      makeAccount({
        id: 'wallet-usd',
        type: 'wallet',
        currency: 'USD',
        initialBalanceMinor: 10_000,
      }),
      makeAccount({ id: 'savings', type: 'savings', initialBalanceMinor: 500_000 }),
      makeAccount({ id: 'investment', type: 'investment', initialBalanceMinor: 900_000 }),
    ]

    const liquidity = computeLiquidity(computeAccountBalances(accounts, [], ctx))

    expect(liquidity.bankMinor).toBe(800_000)
    expect(liquidity.cashMinor).toBe(200_000)
    expect(liquidity.walletMinor).toBe(750_000)
    expect(liquidity.liquidMinor).toBe(1_750_000)
    expect(liquidity.savingsMinor).toBe(500_000)
    expect(liquidity.investmentMinor).toBe(900_000)
    expect(liquidity.nonLiquidMinor).toBe(1_400_000)
  })
})

describe('tarjetas de credito', () => {
  it('el retiro de tarjeta genera deuda y efectivo, no gasto de consumo', () => {
    const card = makeCard({ id: 'visa' })
    const cash = makeAccount({ id: 'cash', type: 'cash' })

    const transactions = [
      makeTransaction({ type: 'withdrawal', cardId: 'visa', toAccountId: 'cash', amountMinor: 500_000 }),
      makeTransaction({ type: 'expense', accountId: 'cash', amountMinor: 180_000 }),
    ]

    const balances = computeAccountBalances([cash], transactions, ctx)
    const cards = computeCardStates([card], transactions)

    expect(balances[0]?.currentMinor).toBe(320_000)
    expect(cards[0]?.debtMinor).toBe(500_000)
    expect(computeMonthSummary(transactions).expenseMinor).toBe(180_000)
  })

  it('el pago de tarjeta cancela deuda y no duplica el gasto', () => {
    const card = makeCard({ id: 'visa', limitMinor: 1_000_000 })
    const bank = makeAccount({ id: 'bank', initialBalanceMinor: 2_000_000 })

    const transactions = [
      makeTransaction({ type: 'expense', cardId: 'visa', amountMinor: 300_000 }),
      makeTransaction({ type: 'card_payment', cardId: 'visa', accountId: 'bank', amountMinor: 200_000 }),
    ]

    const balances = computeAccountBalances([bank], transactions, ctx)
    const cards = computeCardStates([card], transactions)
    const summary = computeMonthSummary(transactions)

    expect(balances[0]?.currentMinor).toBe(1_800_000)
    expect(cards[0]?.debtMinor).toBe(100_000)
    expect(cards[0]?.availableMinor).toBe(900_000)
    expect(summary.expenseMinor).toBe(300_000)
    expect(summary.debtPaymentsMinor).toBe(200_000)
  })

  it('ubica el vencimiento en el mes del cierre cuando el dia de pago es posterior', () => {
    const now = new Date('2026-11-17T12:00:00')

    const cooperativa = cardStatementRange(makeCard({ closingDay: 1, dueDay: 10 }), now)
    expect(cooperativa.end.getMonth()).toBe(11) // cierre 01/12
    expect(cooperativa.dueDate.getMonth()).toBe(11) // vencimiento 10/12
    expect(cooperativa.dueDate.getDate()).toBe(10)

    const mastercard = cardStatementRange(makeCard({ closingDay: 27, dueDay: 15 }), now)
    expect(mastercard.dueDate.getMonth()).toBe(11) // vencimiento 15/12
    expect(mastercard.dueDate.getDate()).toBe(15)
  })

  it('un reintegro en tarjeta reduce el gasto', () => {
    const card = makeCard({ id: 'visa' })
    const transactions = [
      makeTransaction({ type: 'expense', cardId: 'visa', amountMinor: 100_000 }),
      makeTransaction({ type: 'income', cardId: 'visa', amountMinor: 30_000 }),
    ]
    const summary = computeMonthSummary(transactions)
    const cards = computeCardStates([card], transactions)
    expect(summary.expenseMinor).toBe(70_000)
    expect(cards[0]?.debtMinor).toBe(70_000)
  })

  it('un aporte a ahorro pagado con tarjeta suma deuda y ahorro, no gasto', () => {
    const card = makeCard({ id: 'caja-mutual', limitMinor: 3_000_000 })
    const savings = makeAccount({
      id: 'jubilacion',
      type: 'savings',
      initialBalanceMinor: 1_000_000,
    })
    const contribution = makeTransaction({
      type: 'savings_contribution',
      cardId: 'caja-mutual',
      toAccountId: 'jubilacion',
      amountMinor: 565_000,
    })

    const balances = computeAccountBalances([savings], [contribution], ctx)
    const cards = computeCardStates([card], [contribution])
    const summary = computeMonthSummary([contribution])

    expect(balances[0]?.currentMinor).toBe(1_565_000)
    expect(cards[0]?.debtMinor).toBe(565_000)
    expect(cards[0]?.availableMinor).toBe(3_000_000 - 565_000)
    expect(summary.savingsMinor).toBe(565_000)
    expect(summary.expenseMinor).toBe(0)
  })
})

describe('prestamos', () => {
  const loan: Loan = {
    id: 'loan-1',
    kind: 'loan',
    name: 'Préstamo auto',
    institution: 'Banco',
    originalPrincipalMinor: 10_000_000,
    interestRate: 12,
    installmentAmountMinor: 500_000,
    installmentsTotal: 24,
    firstDueDate: new Date('2026-01-15T12:00:00.000Z'),
    currency: 'PYG',
    accountId: 'bank',
    categoryId: null,
    isActive: true,
    notes: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    updatedBy: 'user-1',
  }

  it('separa capital de interes en el pago de cuota', () => {
    const payment = makeTransaction({
      type: 'loan_payment',
      loanId: 'loan-1',
      accountId: 'bank',
      amountMinor: 500_000,
      principalMinor: 450_000,
      interestMinor: 50_000,
      categoryId: null,
    })
    const summary = computeMonthSummary([payment])
    const states = computeLoanStates([loan], [payment])

    expect(summary.expenseMinor).toBe(50_000)
    expect(summary.debtPaymentsMinor).toBe(450_000)
    expect(states[0]?.outstandingMinor).toBe(9_550_000)
    expect(states[0]?.installmentsPaid).toBe(1)
    expect(states[0]?.nextDueDate?.getMonth()).toBe(1) // febrero
  })
})

describe('obligaciones del mes', () => {
  const range = { from: new Date(2026, 10, 1), to: new Date(2026, 10, 30, 23, 59, 59, 999) }

  function makeLoan(overrides: Partial<Loan> = {}): Loan {
    return {
      id: 'loan-1',
      kind: 'loan',
      name: 'Préstamo auto',
      institution: 'Banco',
      originalPrincipalMinor: 10_000_000,
      interestRate: 12,
      installmentAmountMinor: 500_000,
      installmentsTotal: 24,
      firstDueDate: new Date(2026, 10, 15),
      currency: 'PYG',
      accountId: 'bank',
      categoryId: null,
      isActive: true,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      updatedBy: 'user-1',
      ...overrides,
    }
  }

  it('suma la cuota del prestamo y el saldo de la tarjeta que vencen en el mes', () => {
    const loan = makeLoan()
    const card = makeCard({ id: 'visa', dueDay: 5, closingDay: 25 })
    const purchase = makeTransaction({ type: 'expense', cardId: 'visa', amountMinor: 300_000 })

    const obligations = computeMonthlyObligations(
      computeLoanStates([loan], []),
      computeCardStates([card], [purchase]),
      ctx,
      range,
    )

    expect(obligations.loansMinor).toBe(500_000)
    expect(obligations.cardsMinor).toBe(300_000)
    expect(obligations.totalMinor).toBe(800_000)
  })

  it('no cuenta prestamos que vencen despues del mes ni tarjetas sin deuda', () => {
    const loan = makeLoan({ firstDueDate: new Date(2026, 11, 15) })
    const card = makeCard({ id: 'visa' })

    const obligations = computeMonthlyObligations(
      computeLoanStates([loan], []),
      computeCardStates([card], []),
      ctx,
      range,
    )

    expect(obligations.totalMinor).toBe(0)
  })

  it('convierte la deuda de una tarjeta en otra moneda a la moneda base', () => {
    const card = makeCard({ id: 'visa', currency: 'USD' })
    const purchase = makeTransaction({
      type: 'expense',
      cardId: 'visa',
      amountMinor: 30_000,
      currency: 'USD',
      baseAmountMinor: 2_250_000,
      fxRate: 7500,
    })

    const obligations = computeMonthlyObligations(
      [],
      computeCardStates([card], [purchase]),
      ctx,
      range,
    )

    expect(obligations.cardsMinor).toBe(2_250_000)
  })
})

describe('multi-moneda', () => {
  it('prorratea interes y comision a moneda base en el resumen', () => {
    const interestCategory = makeCategory({ id: 'cat-interest', name: 'Intereses' })
    const payment = makeTransaction({
      type: 'loan_payment',
      accountId: 'bank',
      loanId: 'loan-1',
      categoryId: 'cat-interest',
      amountMinor: 10_000,
      currency: 'USD',
      baseAmountMinor: 750_000,
      fxRate: 7500,
      principalMinor: 8_000,
      interestMinor: 2_000,
    })
    const withdrawal = makeTransaction({
      type: 'withdrawal',
      cardId: 'visa',
      toAccountId: 'cash',
      amountMinor: 10_000,
      currency: 'USD',
      baseAmountMinor: 750_000,
      fxRate: 7500,
      feeMinor: 500,
    })

    const summary = computeMonthSummary([payment, withdrawal])
    expect(summary.expenseMinor).toBe(150_000 + 37_500)
    expect(summary.debtPaymentsMinor).toBe(600_000)

    const breakdown = computeCategoryBreakdown([payment], [interestCategory])
    expect(breakdown[0]?.amountMinor).toBe(150_000)
  })
})

describe('presupuestos y series', () => {
  it('calcula el porcentaje usado de un presupuesto', () => {
    const groceries = makeCategory({ id: 'cat-food', name: 'Supermercado' })
    const budget: Budget = {
      id: 'b1',
      period: '2026-11',
      categoryId: 'cat-food',
      amountMinor: 500_000,
      currency: 'PYG',
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      updatedBy: 'user-1',
    }
    const transactions = [
      makeTransaction({ type: 'expense', categoryId: 'cat-food', accountId: 'cash', amountMinor: 250_000 }),
      makeTransaction({ type: 'expense', categoryId: 'cat-food', accountId: 'cash', amountMinor: 100_000 }),
    ]
    const progress = computeBudgetProgress([budget], transactions, [groceries], ctx)
    expect(progress[0]?.spentMinor).toBe(350_000)
    expect(progress[0]?.ratio).toBeCloseTo(0.7)
    expect(progress[0]?.remainingMinor).toBe(150_000)
  })

  it('arma la serie mensual', () => {
    const transactions = [
      makeTransaction({ type: 'income', accountId: 'a', amountMinor: 100_000, date: new Date(2026, 9, 5) }),
      makeTransaction({ type: 'expense', accountId: 'a', amountMinor: 40_000, date: new Date(2026, 10, 5) }),
    ]
    const series = computeMonthlySeries(transactions, ['2026-10', '2026-11'])
    expect(series[0]?.incomeMinor).toBe(100_000)
    expect(series[1]?.expenseMinor).toBe(40_000)
  })
})

describe('proximos vencimientos', () => {
  it('incluye compromisos recurrentes y prestamos', () => {
    const recurring = {
      id: 'r1',
      name: 'Gimnasio',
      type: 'expense' as const,
      amountMinor: 180_000,
      currency: 'PYG' as const,
      frequency: 'monthly' as const,
      intervalDays: null,
      dayOfMonth: 10,
      nextRunAt: new Date('2026-11-12T12:00:00.000Z'),
      accountId: 'cash',
      cardId: null,
      toAccountId: null,
      categoryId: null,
      loanId: null,
      autoGenerate: true,
      isActive: true,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      updatedBy: 'user-1',
    }
    const items = computeUpcoming([recurring], [], [], new Date('2026-11-10T12:00:00.000Z'))
    expect(items).toHaveLength(1)
    expect(items[0]?.label).toBe('Gimnasio')
  })

  it('marca los ingresos recurrentes para no contarlos como compromisos', () => {
    const income = {
      id: 'r-income',
      name: 'Alquiler departamento',
      type: 'income' as const,
      amountMinor: 2_314_269,
      currency: 'PYG' as const,
      frequency: 'monthly' as const,
      intervalDays: null,
      dayOfMonth: 1,
      nextRunAt: new Date('2026-12-01T12:00:00.000Z'),
      accountId: 'cash',
      cardId: null,
      toAccountId: null,
      categoryId: null,
      loanId: null,
      autoGenerate: true,
      isActive: true,
      notes: null,
      createdAt: new Date(),
      updatedAt: new Date(),
      updatedBy: 'user-1',
    }
    const items = computeUpcoming([income], [], [], new Date('2026-11-17T12:00:00.000Z'))
    expect(items).toHaveLength(1)
    expect(items[0]?.isIncome).toBe(true)
  })

  it('calcula la proxima ocurrencia segun frecuencia', () => {
    const base = new Date(2026, 0, 31)
    expect(nextOccurrence(base, 'monthly').getMonth()).toBe(1)
    expect(nextOccurrence(base, 'weekly').getDate()).toBe(7)
    expect(nextOccurrence(base, 'yearly').getFullYear()).toBe(2027)
    expect(nextOccurrence(base, 'custom', 10).getDate()).toBe(10)
  })
})
