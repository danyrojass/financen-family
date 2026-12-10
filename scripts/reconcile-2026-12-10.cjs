/**
 * Conciliación 2026-12-10: Itaú contra extracto bancario + Takenos en cero.
 *
 * Fuente de verdad: extracto del usuario.
 *   Saldo al cierre de noviembre: G. 445.444
 *   Saldo al cierre del 10/12:    G. 747.431
 *
 * Tareas:
 *  1. Anclar Itaú al saldo real de noviembre (445.444) y registrar todos los
 *     movimientos del extracto que faltaban (débito de ahorro programado,
 *     Personal Pay, transferencias SPI/Internet Banking, etc.).
 *  2. Corregir fechas/importes de movimientos ya cargados que no coincidían
 *     con el extracto (Cuevas Hermanos 1.767.600, pagos de préstamo y tarjetas
 *     del 9/12, transferencia Takenos -> Itaú del 9/12).
 *  3. Eliminar el borrador pendiente duplicado del refuerzo anual del vehículo.
 *  4. Registrar la transferencia Takenos -> Itaú de G. 603.616 del 10/12 y
 *     dejar Takenos en USD 0.
 *
 * Uso:
 *   node scripts/reconcile-2026-12-10.cjs            -> dry-run
 *   node scripts/reconcile-2026-12-10.cjs --apply    -> aplica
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

const BALANCE_AS_OF = new Date(2026, 10, 29, 23, 59, 59, 999) // fin 29/11 local
const ITAU_ANCHOR_MINOR = 445_444 // saldo real al cierre de noviembre
const ITAU_TARGET_MINOR = 747_431 // saldo real al cierre del 10/12
const TAKENOS_TARGET_MINOR = 0
const USD_RATE = 6_089.39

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
  return { acc, current: acc.initialBalanceMinor + accountDelta(transactions, accountId, cutoff), cutoff }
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
  const loanCol = h.collection('loans')

  const [txSnap, accSnap, loanSnap, hhDoc] = await Promise.all([
    txCol.get(),
    accCol.get(),
    loanCol.get(),
    h.get(),
  ])
  const txs = txSnap.docs.map((d) => ({ id: d.id, ...d.data() }))
  const accs = new Map(accSnap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]))
  const loans = new Map(loanSnap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]))
  const byId = new Map(txs.map((t) => [t.id, t]))

  const rate = hhDoc.data().fxRates?.USD
  if (!rate || rate <= 0) throw new Error('Falta fxRates.USD en el hogar')

  const itauBefore = accountBalance(accs, txs, 'acc_itau')
  const takenosBefore = accountBalance(accs, txs, 'acc_takenos')
  console.log(`\nItaú actual: ${itauBefore.current} PYG (ancla ${itauBefore.acc.initialBalanceMinor})`)
  console.log(`Takenos actual: ${takenosBefore.current} USD minor`)
  console.log(`Objetivo: Itaú ${ITAU_TARGET_MINOR} PYG · Takenos ${TAKENOS_TARGET_MINOR} USD minor`)

  const now = Timestamp.now()
  const ops = []

  const sameDate = (value, date) =>
    value?.toDate?.()?.getTime?.() === date.getTime()

  function updateTx(id, patch, summary, guard) {
    const tx = byId.get(id)
    if (!tx) throw new Error(`No existe la transacción ${id}`)
    if (guard) guard(tx)
    const pendingPatch = {}
    for (const [key, value] of Object.entries(patch)) {
      if (key === 'date') {
        if (!sameDate(tx.date, value)) pendingPatch.date = Timestamp.fromDate(value)
        continue
      }
      if (tx[key] !== value) pendingPatch[key] = value
    }
    const description = `${tx.description} (${id})`
    if (Object.keys(pendingPatch).length === 0) {
      console.log(`[SKIP] ${description}: ya coincide con el extracto`)
      return
    }
    console.log(`[UPDATE] ${description}`)
    for (const [key, value] of Object.entries(pendingPatch)) {
      const from = key === 'date' ? tx.date?.toDate?.().toISOString() : tx[key]
      const to = value instanceof Timestamp ? value.toDate().toISOString() : value
      console.log(`   ${key}: ${from} -> ${to}`)
    }
    ops.push({
      type: 'update',
      ref: txCol.doc(id),
      data: { ...pendingPatch, updatedAt: now, updatedBy: OWNER_UID },
    })
    ops.push({
      type: 'set',
      ref: txCol.doc(id).collection('audit').doc(),
      data: {
        action: 'updated',
        by: OWNER_UID,
        byName: OWNER_NAME.slice(0, 120),
        at: now,
        summary: summary.slice(0, 500),
        changes: null,
      },
    })
  }

  function baseTxDoc({
    type,
    date,
    description,
    amountMinor,
    currency,
    baseAmountMinor,
    fxRate,
    accountId = null,
    toAccountId = null,
    toAmountMinor = null,
    cardId = null,
    loanId = null,
    principalMinor = null,
    interestMinor = null,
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
      categoryId: null,
      accountId,
      toAccountId,
      toAmountMinor,
      cardId,
      loanId,
      commitmentId: null,
      principalMinor,
      interestMinor,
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
    const current = txs.find((t) => t.id === doc.__id)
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
        // Se restaura y se reescribe con los valores del extracto.
        console.log(`[RESTORE+UPDATE] ${doc.description} (${doc.__id})`)
        ops.push({ type: 'set', ref: txCol.doc(doc.__id), data: clean })
        ops.push({
          type: 'set',
          ref: txCol.doc(doc.__id).collection('audit').doc(),
          data: {
            action: 'restored',
            by: OWNER_UID,
            byName: OWNER_NAME.slice(0, 120),
            at: now,
            summary: summary.slice(0, 500),
            changes: null,
          },
        })
        return
      }
      throw new Error(`La transacción ${doc.__id} existe pero difiere del extracto: ${differences.join(', ')}`)
    }
    console.log(`[ADD] ${doc.description} ${doc.amountMinor} ${doc.currency} (${doc.__id})`)
    ops.push({ type: 'set', ref: txCol.doc(doc.__id), data: clean })
    ops.push({
      type: 'set',
      ref: txCol.doc(doc.__id).collection('audit').doc(),
      data: {
        action: 'created',
        by: OWNER_UID,
        byName: OWNER_NAME.slice(0, 120),
        at: now,
        summary: summary.slice(0, 500),
        changes: null,
      },
    })
  }

  // ---------------------------------------------------------------- 1. Ancla
  console.log('\n--- Ancla de Itaú (saldo real al cierre de noviembre) ---')
  if (itauBefore.acc.initialBalanceMinor === ITAU_ANCHOR_MINOR) {
    console.log('[SKIP] ancla ya en 445.444')
  } else if (itauBefore.acc.initialBalanceMinor === 429_844) {
    console.log('[UPDATE] ancla 429.844 -> 445.444')
    ops.push({
      type: 'update',
      ref: accCol.doc('acc_itau'),
      data: {
        initialBalanceMinor: ITAU_ANCHOR_MINOR,
        balanceAsOf: Timestamp.fromDate(BALANCE_AS_OF),
        updatedAt: now,
        updatedBy: OWNER_UID,
      },
    })
  } else {
    throw new Error(`Ancla de Itaú inesperada: ${itauBefore.acc.initialBalanceMinor}`)
  }

  // ------------------------------------------------- 2. Correcciones de datos
  console.log('\n--- Correcciones de movimientos ya cargados ---')

  updateTx(
    'e9797977-bd6c-49bf-aa9e-75ebaf6df47b',
    { date: day(12, 1) },
    'Cuota de seguro del préstamo: el extracto la registra el 01/12 (comp. 4294345), no el 02/12.',
    (tx) => {
      if (tx.amountMinor !== 83_088 || tx.type !== 'expense') throw new Error('Cuota de seguro inesperada')
    },
  )

  updateTx(
    'b2a20b54-2cd6-4b3d-b7b1-688753245945',
    {
      date: day(12, 2),
      amountMinor: 1_767_600,
      baseAmountMinor: 1_767_600,
      principalMinor: 1_767_600,
      description: 'Pago Vehículo - Cuevas Hermanos (Nissan)',
    },
    'Cuota del vehículo: el extracto muestra G. 1.767.600 el 02/12 (comp. 9283673, Cuevas Hermanos - Nissan). Se corrige el importe y la fecha.',
    (tx) => {
      if (tx.type !== 'loan_payment' || tx.loanId !== 'loan_vehiculo') throw new Error('Pago de vehículo inesperado')
    },
  )

  console.log('\n--- Préstamo vehículo: importe de cuota ---')
  {
    const loan = loans.get('loan_vehiculo')
    if (!loan) throw new Error('Falta loan_vehiculo')
    if (loan.installmentAmountMinor === 1_767_600) {
      console.log('[SKIP] cuota ya en G. 1.767.600')
    } else if (loan.installmentAmountMinor === 1_767_000) {
      console.log('[UPDATE] cuota del plan 1.767.000 -> 1.767.600')
      ops.push({
        type: 'update',
        ref: loanCol.doc('loan_vehiculo'),
        data: { installmentAmountMinor: 1_767_600, updatedAt: now, updatedBy: OWNER_UID },
      })
    } else {
      throw new Error(`Cuota del vehículo inesperada: ${loan.installmentAmountMinor}`)
    }
  }

  updateTx(
    'c7e84c1b-9e31-4d7e-84ca-86ddf3e387b2',
    { description: 'Pago Itaú - Entrega inicial vehículo' },
    'Descripción corregida: el pago corresponde al préstamo Itaú - Entrega inicial vehículo.',
    (tx) => {
      if (tx.amountMinor !== 676_269 || tx.type !== 'loan_payment') throw new Error('Pago 676.269 inesperado')
    },
  )

  updateTx(
    '36732d05-3023-4c64-9d33-407122c02bb6',
    { date: day(12, 9) },
    'Transferencia recibida SPI de G. 1.323.500: el extracto la registra el 09/12 (comp. 5880600).',
    (tx) => {
      if (tx.amountMinor !== 1_323_500 || tx.type !== 'income') throw new Error('Ingreso 1.323.500 inesperado')
    },
  )

  updateTx(
    '16d0a452-7c47-43ee-9da1-92e37f5d4e2f',
    { date: day(12, 9) },
    'Transferencia Takenos -> Itaú de G. 18.102.316: el extracto la registra el 09/12 (comp. 6227718, Transf. Crédito SIPAP).',
    (tx) => {
      if (tx.toAmountMinor !== 18_102_316 || tx.toAccountId !== 'acc_itau') throw new Error('Transferencia Takenos inesperada')
    },
  )

  updateTx(
    '0b389e65-2e80-4aca-9f3c-e37184f6348a',
    { date: day(12, 9), principalMinor: 3_465_453, interestMinor: 38_856 },
    'Pago del préstamo Itaú Vivienda: el extracto lo registra el 09/12 (comp. 1094822) por G. 3.504.309 (capital G. 3.465.453 + interés G. 38.856).',
    (tx) => {
      if (tx.amountMinor !== 3_504_309 || tx.type !== 'loan_payment') throw new Error('Pago vivienda inesperado')
    },
  )

  updateTx(
    'b7821f0f-33bc-4571-8176-ecb2fb5a47d1',
    { date: day(12, 9), principalMinor: 979_887, interestMinor: 26_105 },
    'Pago del préstamo Itaú Refacciones: el extracto lo registra el 09/12 (comp. 1338166) por G. 1.005.992 (capital G. 979.887 + interés G. 26.105).',
    (tx) => {
      if (tx.amountMinor !== 1_005_992 || tx.type !== 'loan_payment') throw new Error('Pago refacciones inesperado')
    },
  )

  updateTx(
    'd42964e3-0123-474a-a86b-5a9c395eaa45',
    { date: day(12, 9) },
    'Pago de tarjeta Visa Cooperativa Ypacaraí de G. 1.500.000: el extracto lo registra el 09/12 (comp. 1538004).',
    (tx) => {
      if (tx.amountMinor !== 1_500_000 || tx.type !== 'card_payment' || tx.cardId !== 'card_coop_ypac') {
        throw new Error('Pago de tarjeta 1.500.000 inesperado')
      }
    },
  )

  updateTx(
    '2e90e624-8ac6-4b66-a529-202b02098f91',
    {
      date: day(12, 9),
      amountMinor: 2_800_000,
      baseAmountMinor: 2_800_000,
      principalMinor: 2_626_404,
      interestMinor: 173_596,
      description: 'Pago Cooperativa Ypacaraí (SPI)',
    },
    'Pago del préstamo Cooperativa Ypacaraí: se corresponde con la transferencia enviada SPI de G. 2.800.000 del 09/12 (comp. 6243808). Capital G. 2.626.404 + interés G. 173.596.',
    (tx) => {
      if (tx.type !== 'loan_payment' || tx.loanId !== 'loan_coop_ypac') throw new Error('Pago de cooperativa inesperado')
    },
  )

  // ---------------------------------------------- 3. Borrador duplicado 8.4M
  console.log('\n--- Borrador duplicado del refuerzo anual del vehículo ---')
  {
    const dup = byId.get('tx_2026-12-01_refuerzo_vehiculo')
    if (!dup) throw new Error('No existe el borrador tx_2026-12-01_refuerzo_vehiculo')
    if (dup.deletedAt) {
      console.log('[SKIP] ya eliminado')
    } else {
      if (dup.amountMinor !== 8_400_000 || dup.status !== 'pending') {
        throw new Error('El borrador del refuerzo no es el esperado')
      }
      console.log('[SOFT-DELETE] Refuerzo anual vehículo (borrador duplicado de G. 8.400.000)')
      ops.push({
        type: 'update',
        ref: txCol.doc(dup.id),
        data: { deletedAt: now, deletedBy: OWNER_UID, updatedAt: now, updatedBy: OWNER_UID },
      })
      ops.push({
        type: 'set',
        ref: txCol.doc(dup.id).collection('audit').doc(),
        data: {
          action: 'deleted',
          by: OWNER_UID,
          byName: OWNER_NAME.slice(0, 120),
          at: now,
          summary:
            'Borrador duplicado: el refuerzo anual del vehículo ya está registrado como gasto confirmado de G. 8.400.000 del 09/12, que coincide con el débito del extracto.',
          changes: null,
        },
      })
    }
  }

  // ------------------------------------------- 4. Movimientos faltantes Itaú
  console.log('\n--- Movimientos del extracto que faltaban ---')

  createTx(
    {
      __id: 'tx_2026-12-02_ahorro_programado',
      ...baseTxDoc({
        id: 'tx_2026-12-02_ahorro_programado',
        type: 'savings_contribution',
        date: day(12, 2),
        description: 'Débito automático ahorro programado Sudameris',
        amountMinor: 700_000,
        currency: 'PYG',
        baseAmountMinor: 700_000,
        fxRate: 1,
        accountId: 'acc_itau',
        toAccountId: 'acc_ahorro_sudameris',
        toAmountMinor: 700_000,
      }),
    },
    'Débito automático de ahorro programado de G. 700.000 del 02/12 (comp. 898237), transferido a la cuenta Ahorro programado Sudameris.',
  )

  createTx(
    {
      __id: 'tx_2026-12-02_personal_pay',
      ...baseTxDoc({
        id: 'tx_2026-12-02_personal_pay',
        type: 'expense',
        date: day(12, 2),
        description: 'Personal Pay - carga de billetera',
        amountMinor: 15_000,
        currency: 'PYG',
        baseAmountMinor: 15_000,
        fxRate: 1,
        accountId: 'acc_itau',
      }),
    },
    'Carga de billetera Personal Pay de G. 15.000 del 02/12 (comp. 7708843).',
  )

  createTx(
    {
      __id: 'tx_2026-12-03_spi_enviada_65000',
      ...baseTxDoc({
        id: 'tx_2026-12-03_spi_enviada_65000',
        type: 'expense',
        date: day(12, 3),
        description: 'Transferencia enviada SPI',
        amountMinor: 65_000,
        currency: 'PYG',
        baseAmountMinor: 65_000,
        fxRate: 1,
        accountId: 'acc_itau',
        notes: 'Comprobante 3558924. Destinatario no identificado en el extracto.',
      }),
    },
    'Transferencia enviada SPI de G. 65.000 del 03/12 (comp. 3558924).',
  )

  createTx(
    {
      __id: 'tx_2026-12-04_banking_enviada_53000',
      ...baseTxDoc({
        id: 'tx_2026-12-04_banking_enviada_53000',
        type: 'expense',
        date: day(12, 4),
        description: 'Transferencia Internet Banking',
        amountMinor: 53_000,
        currency: 'PYG',
        baseAmountMinor: 53_000,
        fxRate: 1,
        accountId: 'acc_itau',
        notes: 'Comprobante 3945889. Destinatario no identificado en el extracto.',
      }),
    },
    'Transferencia Internet Banking de G. 53.000 del 04/12 (comp. 3945889).',
  )

  createTx(
    {
      __id: 'tx_2026-12-09_banking_recibida_100000',
      ...baseTxDoc({
        id: 'tx_2026-12-09_banking_recibida_100000',
        type: 'income',
        date: day(12, 9),
        description: 'Transferencia recibida - Internet Banking',
        amountMinor: 100_000,
        currency: 'PYG',
        baseAmountMinor: 100_000,
        fxRate: 1,
        accountId: 'acc_itau',
        notes: 'Comprobante 4155754.',
      }),
    },
    'Transferencia recibida por Internet Banking de G. 100.000 del 09/12 (comp. 4155754).',
  )

  createTx(
    {
      __id: 'tx_2026-12-09_banking_enviada_30000',
      ...baseTxDoc({
        id: 'tx_2026-12-09_banking_enviada_30000',
        type: 'expense',
        date: day(12, 9),
        description: 'Transferencia Internet Banking',
        amountMinor: 30_000,
        currency: 'PYG',
        baseAmountMinor: 30_000,
        fxRate: 1,
        accountId: 'acc_itau',
        notes: 'Comprobante 4076429. Destinatario no identificado en el extracto.',
      }),
    },
    'Transferencia Internet Banking de G. 30.000 del 09/12 (comp. 4076429).',
  )

  createTx(
    {
      __id: 'tx_2026-12-09_banking_enviada_100000',
      ...baseTxDoc({
        id: 'tx_2026-12-09_banking_enviada_100000',
        type: 'expense',
        date: day(12, 9),
        description: 'Transferencia Internet Banking',
        amountMinor: 100_000,
        currency: 'PYG',
        baseAmountMinor: 100_000,
        fxRate: 1,
        accountId: 'acc_itau',
        notes: 'Comprobante 4155802. Destinatario no identificado en el extracto.',
      }),
    },
    'Transferencia Internet Banking de G. 100.000 del 09/12 (comp. 4155802).',
  )

  createTx(
    {
      __id: 'tx_2026-12-09_spi_enviada_20000',
      ...baseTxDoc({
        id: 'tx_2026-12-09_spi_enviada_20000',
        type: 'expense',
        date: day(12, 9),
        description: 'Transferencia enviada SPI',
        amountMinor: 20_000,
        currency: 'PYG',
        baseAmountMinor: 20_000,
        fxRate: 1,
        accountId: 'acc_itau',
        notes: 'Comprobante 4756739. Destinatario no identificado en el extracto.',
      }),
    },
    'Transferencia enviada SPI de G. 20.000 del 09/12 (comp. 4756739).',
  )

  // --------------------------------------- 5. Transferencia Takenos del 10/12
  console.log('\n--- Takenos: saldo previo y transferencia del 10/12 ---')

  const TAKENOS_USD_MINOR = 9_913 // USD 99,13: saldo disponible antes de transferir
  const takenosBaseMinor = Math.round((TAKENOS_USD_MINOR * rate) / 100)
  const TAKENOS_ACCREDITED_MINOR = 603_616

  createTx(
    {
      __id: 'tx_2026-12-10_takenos_ajuste_usd99',
      ...baseTxDoc({
        id: 'tx_2026-12-10_takenos_ajuste_usd99',
        type: 'adjustment',
        date: day(12, 10),
        description: 'Ajuste conciliación Takenos (saldo previo a la transferencia)',
        amountMinor: TAKENOS_USD_MINOR,
        currency: 'USD',
        baseAmountMinor: takenosBaseMinor,
        fxRate: rate,
        accountId: 'acc_takenos',
        notes:
          'Saldo en Takenos que no estaba registrado y que el usuario transfirió a Itaú el 10/12. Takenos queda en USD 0.',
      }),
    },
    'Ajuste de conciliación: USD 99,13 disponibles en Takenos antes de la transferencia a Itaú del 10/12.',
  )

  createTx(
    {
      __id: 'tx_2026-12-10_takenos_itau_603616',
      ...baseTxDoc({
        id: 'tx_2026-12-10_takenos_itau_603616',
        type: 'transfer',
        date: day(12, 10, 12),
        description: 'Takenos -> Itaú',
        amountMinor: TAKENOS_USD_MINOR,
        currency: 'USD',
        baseAmountMinor: takenosBaseMinor,
        fxRate: rate,
        accountId: 'acc_takenos',
        toAccountId: 'acc_itau',
        toAmountMinor: TAKENOS_ACCREDITED_MINOR,
        notes: 'Comprobante 6617213 (Transferenc. Recibida SPI). Deja Takenos en USD 0.',
      }),
    },
    'Transferencia Takenos -> Itaú de G. 603.616 del 10/12 (comp. 6617213): USD 99,13 de origen, Takenos queda en USD 0.',
  )

  console.log(`\nTotal operaciones: ${ops.length}`)
  if (!apply) {
    console.log('Dry-run: no se escribieron cambios. Ejecutá con --apply para aplicar.')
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

  // ------------------------------------------------------------ Verificación
  const [txAfter, accAfter] = await Promise.all([txCol.get(), accCol.get()])
  const txsAfter = txAfter.docs.map((d) => ({ id: d.id, ...d.data() }))
  const accsAfter = new Map(accAfter.docs.map((d) => [d.id, { id: d.id, ...d.data() }]))
  const itau = accountBalance(accsAfter, txsAfter, 'acc_itau')
  const takenos = accountBalance(accsAfter, txsAfter, 'acc_takenos')
  console.log(`\nItaú: ${itau.current} PYG (objetivo ${ITAU_TARGET_MINOR})`)
  console.log(`Takenos: ${takenos.current} USD minor (objetivo ${TAKENOS_TARGET_MINOR})`)
  if (itau.current !== ITAU_TARGET_MINOR) throw new Error(`Itaú no coincide: ${itau.current} vs ${ITAU_TARGET_MINOR}`)
  if (takenos.current !== TAKENOS_TARGET_MINOR) throw new Error(`Takenos no quedó en cero: ${takenos.current}`)
  console.log('Verificación OK.')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
