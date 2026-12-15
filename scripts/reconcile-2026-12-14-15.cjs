/**
 * Conciliación 14/12–15/12: cancelación del ahorro programado Sudameris,
 * movimientos de la cuenta Sudameris y compras con la Mastercard Sudameris.
 *
 * Fuente de verdad: informe del usuario (14/12 y 15/12).
 *   - Canceló el ahorro programado Sudameris y le transfirieron G. 3.516.709
 *     a su cuenta Sudameris.
 *   - Retiró G. 300.000 en efectivo.
 *   - Pagó la tarjeta Mastercard Sudameris G. 2.677.380.
 *   - Se transfirió G. 540.025 a Itaú.
 *   - Compras con la tarjeta: Amazon G. 164.647, Uber G. 60.000,
 *     Personal (telecomunicaciones) G. 390.800 (14/12) y Biggie G. 82.230 (15/12).
 *   - Saldo final informado: cuenta Sudameris G. 0; disponible de la tarjeta
 *     G. 3.645.615 (límite G. 6.000.000 - deuda G. 2.354.385).
 *
 * No hay regla recurrente para el ahorro programado: era la cuenta
 * `acc_ahorro_sudameris` (nota: "Programa de ahorro de G. 200.000/mes ...
 * Finaliza el 24/06/2030"). Al cancelarse y quedar en G. 0 se da de baja
 * lógica la cuenta. El saldo del programa era G. 3.400.000, por lo que se
 * registra un ajuste de G. 116.709 (rendimiento/acumulado no contabilizado)
 * antes del rescate total.
 *
 * Uso:
 *   node scripts/reconcile-2026-12-14-15.cjs            -> dry-run
 *   node scripts/reconcile-2026-12-14-15.cjs --apply    -> aplica
 *
 * Idempotente por IDs deterministas y valores esperados.
 */
const path = require('node:path')
const fs = require('node:fs')
const { createRequire } = require('node:module')

const ROOT = path.resolve(__dirname, '..')
const requireFromFunctions = createRequire(path.join(ROOT, 'functions/package.json'))
const { initializeApp, cert, getApps } = requireFromFunctions('firebase-admin/app')
const { getFirestore, Timestamp } = requireFromFunctions('firebase-admin/firestore')

const SERVICE_ACCOUNT = path.join(ROOT, 'financen-family.json')
const HID = '497e6594-dfbe-49a4-a2a3-cb34604e4610'
const OWNER_UID = 'FcRxr3GQSqNyrZtmcPYAJv37fXg1'
const OWNER_NAME = 'Daniel Rojas'

const SUDAMERIS_TARGET_MINOR = 0
const AHORRO_TARGET_MINOR = 0
const EFECTIVO_TARGET_MINOR = 310_000
const ITAU_TARGET_MINOR = 1_073_956
const CARD_TARGET_DEBT_MINOR = 2_354_385
const CARD_TARGET_AVAILABLE_MINOR = 3_645_615

const day = (m, d, hour = 0) => new Date(2026, m - 1, d, hour, 0, 0, 0)

/** Igual al motor de saldos (src/domain/ledger.ts). */
function accountDelta(transactions, accountId, cutoffMs) {
  let delta = 0
  for (const tx of transactions) {
    if (tx.deletedAt || tx.status !== 'confirmed') continue
    const at = tx.date?.toDate?.()
    if (!at || at.getTime() <= cutoffMs) continue
    const dest = tx.toAmountMinor ?? tx.amountMinor
    switch (tx.type) {
      case 'expense':
        if (!tx.cardId && tx.accountId === accountId) delta -= Math.trunc(tx.amountMinor || 0)
        break
      case 'income':
        if (!tx.cardId && tx.accountId === accountId) delta += Math.trunc(tx.amountMinor || 0)
        break
      case 'transfer':
      case 'savings_contribution':
      case 'savings_withdrawal':
        if (tx.accountId === accountId) delta -= Math.trunc(tx.amountMinor || 0)
        if (tx.toAccountId === accountId) delta += Math.trunc(dest || 0)
        break
      case 'withdrawal':
        if (tx.toAccountId === accountId) delta += Math.trunc(dest || 0)
        break
      case 'card_payment':
      case 'loan_payment':
        if (tx.accountId === accountId) delta -= Math.trunc(tx.amountMinor || 0)
        break
      case 'adjustment':
        if (!tx.cardId && tx.accountId === accountId) delta += Math.trunc(tx.amountMinor || 0)
        break
      default:
        break
    }
  }
  return delta
}

function accountBalance(accounts, transactions, accountId) {
  const acc = accounts.get(accountId)
  const cutoff = acc.balanceAsOf?.toDate?.().getTime() ?? 0
  return { acc, current: acc.initialBalanceMinor + accountDelta(transactions, accountId, cutoff) }
}

function cardState(cards, transactions, cardId) {
  const card = cards.get(cardId)
  let charged = 0
  let paid = 0
  for (const tx of transactions) {
    if (tx.deletedAt || tx.status !== 'confirmed' || tx.cardId !== cardId) continue
    switch (tx.type) {
      case 'expense':
      case 'savings_contribution':
      case 'adjustment':
        charged += Math.trunc(tx.amountMinor || 0)
        break
      case 'withdrawal':
        charged += Math.trunc(tx.amountMinor || 0) + Math.trunc(tx.feeMinor || 0)
        break
      case 'income':
      case 'card_payment':
        paid += Math.trunc(tx.amountMinor || 0)
        break
      default:
        break
    }
  }
  const debt = charged - paid
  return { card, charged, paid, debt, available: card.limitMinor - debt }
}

async function main() {
  const apply = process.argv.includes('--apply')
  console.log(`Modo: ${apply ? 'APLICAR' : 'DRY-RUN'}`)

  if (!getApps().length) {
    initializeApp({ credential: cert(JSON.parse(fs.readFileSync(SERVICE_ACCOUNT, 'utf8'))) })
  }
  const db = getFirestore()
  const h = db.collection('households').doc(HID)
  const txCol = h.collection('transactions')
  const accCol = h.collection('accounts')

  const [txSnap, accSnap, cardSnap, recSnap] = await Promise.all([
    txCol.get(),
    accCol.get(),
    h.collection('cards').get(),
    h.collection('reconciliationItems').get(),
  ])
  const txs = txSnap.docs.map((d) => ({ id: d.id, ...d.data() }))
  const byId = new Map(txs.map((t) => [t.id, t]))
  const accs = new Map(accSnap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]))
  const cards = new Map(cardSnap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]))
  const openRecon = recSnap.docs.filter((d) => d.data().status !== 'resolved')

  const before = {
    sudameris: accountBalance(accs, txs, 'acc_sudameris').current,
    ahorro: accountBalance(accs, txs, 'acc_ahorro_sudameris').current,
    efectivo: accountBalance(accs, txs, 'acc_efectivo').current,
    itau: accountBalance(accs, txs, 'acc_itau').current,
    card: cardState(cards, txs, 'card_mc_sudameris'),
  }
  console.log(`\nSudameris ${before.sudameris} · Ahorro programado ${before.ahorro} · Efectivo ${before.efectivo} · Itaú ${before.itau} PYG`)
  console.log(`TC Sudameris: deuda ${before.card.debt} · disponible ${before.card.available} PYG`)
  console.log(`Conciliaciones abiertas: ${openRecon.length}`)

  // El script puede correr antes o después de aplicarse: en el segundo caso
  // todas las operaciones deben resultar SKIP (idempotencia).
  const expectedBalances = {
    before: {
      'acc_sudameris': 696,
      'acc_ahorro_sudameris': 3_400_000,
      'acc_efectivo': 10_000,
      'acc_itau': 533_931,
      cardDebt: 4_334_088,
    },
    after: {
      'acc_sudameris': SUDAMERIS_TARGET_MINOR,
      'acc_ahorro_sudameris': AHORRO_TARGET_MINOR,
      'acc_efectivo': EFECTIVO_TARGET_MINOR,
      'acc_itau': ITAU_TARGET_MINOR,
      cardDebt: CARD_TARGET_DEBT_MINOR,
    },
  }
  const matches = (phase) =>
    Object.entries(expectedBalances[phase]).every(([id, expected]) =>
      id === 'cardDebt' ? before.card.debt === expected : accountBalance(accs, txs, id).current === expected,
    )
  const phase = matches('before') ? 'before' : matches('after') ? 'after' : null
  if (!phase) throw new Error('El estado actual de Firestore no coincide ni con el anterior ni con el esperado después de aplicar')
  console.log(`Estado detectado: ${phase === 'before' ? 'ANTERIOR a la conciliación' : 'YA CONCILIADO (segunda pasada)'}`)

  const now = Timestamp.now()
  const ops = []

  const sameDate = (value, date) => value?.toDate?.()?.getTime?.() === date.getTime()

  function baseTxDoc({
    type,
    date,
    description,
    amountMinor,
    currency = 'PYG',
    baseAmountMinor = amountMinor,
    fxRate = 1,
    accountId = null,
    toAccountId = null,
    toAmountMinor = null,
    cardId = null,
    categoryId = null,
    notes = null,
  }) {
    return {
      householdId: HID,
      type,
      date: Timestamp.fromDate(date),
      description,
      amountMinor,
      currency,
      baseAmountMinor,
      fxRate,
      categoryId,
      accountId,
      toAccountId,
      toAmountMinor,
      cardId,
      loanId: null,
      commitmentId: null,
      principalMinor: null,
      interestMinor: null,
      feeMinor: null,
      installmentPlanId: null,
      installmentIndex: null,
      installmentCount: null,
      createdBy: OWNER_UID,
      createdByName: OWNER_NAME,
      entryMethod: 'manual',
      status: 'confirmed',
      recurringId: null,
      rawTranscript: null,
      confidence: null,
      notes,
      deletedAt: null,
      deletedBy: null,
      updatedAt: now,
      updatedBy: OWNER_UID,
      createdAt: now,
    }
  }

  function createTx(doc, summary) {
    const current = byId.get(doc.__id)
    const clean = { ...doc }
    delete clean.__id
    if (current) {
      const differences = Object.keys(clean).filter((key) => {
        if (key === 'date' || key === 'createdAt' || key === 'updatedAt') return false
        return current[key] !== clean[key]
      })
      if (!current.deletedAt && differences.length === 0) {
        console.log(`[SKIP] ${doc.description}: ya existe (${doc.__id})`)
        return
      }
      if (current.deletedAt) {
        console.log(`[RESTORE+UPDATE] ${doc.description} (${doc.__id})`)
        ops.push({ type: 'set', ref: txCol.doc(doc.__id), data: clean })
        ops.push({
          type: 'set',
          ref: txCol.doc(doc.__id).collection('audit').doc(),
          data: {
            action: 'restored', by: OWNER_UID, byName: OWNER_NAME.slice(0, 120), at: now,
            summary: summary.slice(0, 500), changes: null,
          },
        })
        return
      }
      throw new Error(`La transacción ${doc.__id} existe pero difiere del informe: ${differences.join(', ')}`)
    }
    console.log(`[ADD] ${doc.description} ${doc.amountMinor} ${doc.currency} (${doc.__id})`)
    ops.push({ type: 'set', ref: txCol.doc(doc.__id), data: clean })
    ops.push({
      type: 'set',
      ref: txCol.doc(doc.__id).collection('audit').doc(),
      data: {
        action: 'created', by: OWNER_UID, byName: OWNER_NAME.slice(0, 120), at: now,
        summary: summary.slice(0, 500), changes: null,
      },
    })
  }

  function softDeleteTx(id, summary, expected) {
    const tx = byId.get(id)
    if (!tx) throw new Error(`No existe la transacción ${id}`)
    if (tx.deletedAt) {
      console.log(`[SKIP] ${tx.description} (${id}): ya dado de baja`)
      return
    }
    if (!expected(tx)) throw new Error(`La transacción ${id} no es la esperada`)
    console.log(`[SOFT-DELETE] ${tx.description} (${id})`)
    ops.push({
      type: 'update',
      ref: txCol.doc(id),
      data: { deletedAt: now, deletedBy: OWNER_UID, updatedAt: now, updatedBy: OWNER_UID },
    })
    ops.push({
      type: 'set',
      ref: txCol.doc(id).collection('audit').doc(),
      data: {
        action: 'deleted', by: OWNER_UID, byName: OWNER_NAME.slice(0, 120), at: now,
        summary: summary.slice(0, 500), changes: null,
      },
    })
  }

  function updateAccount(id, patch, summary) {
    const acc = accs.get(id)
    if (!acc) throw new Error(`No existe la cuenta ${id}`)
    const pending = Object.entries(patch).filter(([key, value]) => acc[key] !== value)
    if (pending.length === 0) {
      console.log(`[SKIP] cuenta ${id}: ya coincide`)
      return
    }
    console.log(`[UPDATE] cuenta ${id}: ${pending.map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(', ')}`)
    ops.push({
      type: 'update',
      ref: accCol.doc(id),
      data: { ...Object.fromEntries(pending), updatedAt: now, updatedBy: OWNER_UID },
    })
    ops.push({
      type: 'set',
      ref: accCol.doc(id).collection('audit').doc(),
      data: {
        action: 'updated', by: OWNER_UID, byName: OWNER_NAME.slice(0, 120), at: now,
        summary: summary.slice(0, 500), changes: null,
      },
    })
  }

  console.log('\n--- Cancelación del ahorro programado ---')
  createTx(
    {
      __id: 'tx_2026-12-14_ajuste_ahorro_programado',
      ...baseTxDoc({
        type: 'adjustment',
        date: day(12, 14),
        description: 'Ajuste saldo ahorro programado Sudameris al cancelarse',
        amountMinor: 116_709,
        accountId: 'acc_ahorro_sudameris',
        notes: 'Rendimiento/acumulado no registrado: el saldo del programa era G. 3.400.000 y se rescataron G. 3.516.709.',
      }),
    },
    'Ajuste de G. 116.709 en el ahorro programado Sudameris para reflejar el saldo real rescatado el 14/12.',
  )

  createTx(
    {
      __id: 'tx_2026-12-14_baja_ahorro_programado',
      ...baseTxDoc({
        type: 'savings_withdrawal',
        date: day(12, 14),
        description: 'Rescate ahorro programado Sudameris -> cuenta Sudameris',
        amountMinor: 3_516_709,
        accountId: 'acc_ahorro_sudameris',
        toAccountId: 'acc_sudameris',
        toAmountMinor: 3_516_709,
        notes: 'Cancelación del ahorro programado informada por el usuario el 14/12/2026.',
      }),
    },
    'Rescate total del ahorro programado: G. 3.516.709 transferidos a la cuenta Sudameris el 14/12.',
  )

  console.log('\n--- Movimientos de la cuenta Sudameris ---')
  createTx(
    {
      __id: 'tx_2026-12-14_sudameris_retiro_efectivo',
      ...baseTxDoc({
        type: 'transfer',
        date: day(12, 14),
        description: 'Retiro de efectivo desde Sudameris',
        amountMinor: 300_000,
        accountId: 'acc_sudameris',
        toAccountId: 'acc_efectivo',
        toAmountMinor: 300_000,
        notes: 'Extracción de G. 300.000 en efectivo informada por el usuario el 14/12.',
      }),
    },
    'Retiro de G. 300.000 de la cuenta Sudameris a efectivo el 14/12.',
  )

  createTx(
    {
      __id: 'tx_2026-12-14_pago_tc_sudameris',
      ...baseTxDoc({
        type: 'card_payment',
        date: day(12, 14),
        description: 'Pago tarjeta Mastercard Sudameris',
        amountMinor: 2_677_380,
        accountId: 'acc_sudameris',
        cardId: 'card_mc_sudameris',
      }),
    },
    'Pago de G. 2.677.380 de la tarjeta Mastercard Sudameris con la cuenta Sudameris el 14/12.',
  )

  createTx(
    {
      __id: 'tx_2026-12-14_sudameris_itau',
      ...baseTxDoc({
        type: 'transfer',
        date: day(12, 14),
        description: 'Sudameris -> Itaú',
        amountMinor: 540_025,
        accountId: 'acc_sudameris',
        toAccountId: 'acc_itau',
        toAmountMinor: 540_025,
      }),
    },
    'Transferencia de G. 540.025 de la cuenta Sudameris a Itaú el 14/12.',
  )

  console.log('\n--- Compras con Mastercard Sudameris ---')
  const compras = [
    {
      id: 'tx_2026-12-14_amazon',
      date: 14,
      description: 'Amazon',
      amount: 164_647,
      categoryId: 'ku65cMtSKb8ZWLo4gdrE', // Otros
      summary: 'Compra en Amazon de G. 164.647 con Mastercard Sudameris el 14/12.',
    },
    {
      id: 'tx_2026-12-14_uber_wallet',
      date: 14,
      description: 'Uber - carga de billetera',
      amount: 60_000,
      categoryId: 'jplbDPu78JfYtRLq4emV', // Transporte
      summary: 'Carga de billetera Uber por G. 60.000 con Mastercard Sudameris el 14/12.',
    },
    {
      id: 'tx_2026-12-14_personal_telecom',
      date: 14,
      description: 'Personal (telecomunicaciones)',
      amount: 390_800,
      categoryId: '0XmfIHo6Ydbu11NUFMcL', // Telefonía
      summary: 'Débito de Personal/telecomunicaciones de G. 390.800 con Mastercard Sudameris el 14/12.',
    },
    {
      id: 'tx_2026-12-15_biggie',
      date: 15,
      description: 'Biggie',
      amount: 82_230,
      categoryId: 'hAaEQhUjIGfARRNOwnfi', // Restaurantes
      summary: 'Compra en Biggie de G. 82.230 con Mastercard Sudameris el 15/12.',
    },
  ]
  for (const c of compras) {
    createTx(
      {
        __id: c.id,
        ...baseTxDoc({
          type: 'expense',
          date: day(12, c.date),
          description: c.description,
          amountMinor: c.amount,
          cardId: 'card_mc_sudameris',
          categoryId: c.categoryId,
        }),
      },
      c.summary,
    )
  }

  console.log('\n--- Borrador de Personal duplicado del cargo real ---')
  softDeleteTx(
    'cQcHB5QNFS7LJLXSxbUs',
    'El servicio Personal/Núcleo ya se registró como cargo confirmado de G. 390.800 del 14/12. El borrador pendiente de G. 420.710 del 01/12 duplicaría el débito si se confirma.',
    (tx) => tx.type === 'expense' && tx.amountMinor === 420_710 && tx.cardId === 'card_mc_sudameris' && tx.recurringId === 'rec_personal_nucleo',
  )

  console.log('\n--- Estado de las cuentas del programa cancelado ---')
  updateAccount(
    'acc_ahorro_sudameris',
    {
      isActive: false,
      notes:
        'Ahorro programado cancelado el 14/12/2026: se rescataron G. 3.516.709 (G. 3.400.000 de saldo más G. 116.709 de ajuste) y se transfirieron a la cuenta Sudameris. Saldo final G. 0.',
    },
    'Ahorro programado Sudameris cancelado por el usuario; se da de baja lógica la cuenta luego del rescate total.',
  )
  updateAccount(
    'acc_sudameris',
    {
      notes:
        'Cuenta operativa. Saldo G. 0 al 14/12/2026: rescate del ahorro programado G. 3.516.709, retiro de efectivo G. 300.000, pago de Mastercard G. 2.677.380 y transferencia a Itaú G. 540.025.',
    },
    'Nota de la cuenta Sudameris actualizada con los movimientos del 14/12 y el saldo final informado.',
  )

  // ------------------------------------------------------------ Verificación
  async function verify() {
    const [txAfter, accAfter, cardAfter, recAfter] = await Promise.all([
      txCol.get(), accCol.get(), h.collection('cards').get(), h.collection('reconciliationItems').get(),
    ])
    const txsAfter = txAfter.docs.map((d) => ({ id: d.id, ...d.data() }))
    const accsAfter = new Map(accAfter.docs.map((d) => [d.id, { id: d.id, ...d.data() }]))
    const cardsAfter = new Map(cardAfter.docs.map((d) => [d.id, { id: d.id, ...d.data() }]))
    const openAfter = recAfter.docs.filter((d) => d.data().status !== 'resolved')

    const results = [
      ['Sudameris', accountBalance(accsAfter, txsAfter, 'acc_sudameris').current, SUDAMERIS_TARGET_MINOR],
      ['Ahorro programado', accountBalance(accsAfter, txsAfter, 'acc_ahorro_sudameris').current, AHORRO_TARGET_MINOR],
      ['Efectivo', accountBalance(accsAfter, txsAfter, 'acc_efectivo').current, EFECTIVO_TARGET_MINOR],
      ['Itaú', accountBalance(accsAfter, txsAfter, 'acc_itau').current, ITAU_TARGET_MINOR],
      ['TC Sudameris deuda', cardState(cardsAfter, txsAfter, 'card_mc_sudameris').debt, CARD_TARGET_DEBT_MINOR],
      ['TC Sudameris disponible', cardState(cardsAfter, txsAfter, 'card_mc_sudameris').available, CARD_TARGET_AVAILABLE_MINOR],
      ['Conciliaciones abiertas', openAfter.length, 0],
    ]
    console.log('')
    let failed = false
    for (const [label, actual, expected] of results) {
      const ok = actual === expected
      console.log(`${ok ? 'OK' : 'FAIL'} ${label}: ${actual} (objetivo ${expected})`)
      if (!ok) failed = true
    }
    if (failed) throw new Error('La verificación final no coincidió con los saldos informados')
    console.log('Verificación OK.')
  }

  console.log(`\nTotal operaciones: ${ops.length}`)
  if (!apply) {
    console.log('Dry-run: no se escribieron cambios. Ejecutá con --apply para aplicar.')
    if (phase === 'after') await verify()
    return
  }
  if (ops.length === 0) {
    console.log('Nada que aplicar.')
  } else {
    let batch = db.batch()
    let n = 0
    for (const op of ops) {
      if (op.type === 'set') batch.set(op.ref, op.data)
      else batch.update(op.ref, op.data)
      n++
      if (n === 450) {
        await batch.commit()
        batch = db.batch()
        n = 0
      }
    }
    if (n > 0) await batch.commit()
    console.log('Aplicado OK.')
  }
  await verify()
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
