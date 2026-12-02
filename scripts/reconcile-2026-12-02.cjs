/**
 * Conciliación puntual 2026-12-02:
 * - Elimina el gasto duplicado "Cuevas Hermanos - Cuota" (mismo pago que "Pago Vehículo").
 * - Anclar saldos de cuentas informados por el usuario al 29/11 (antes de los
 *   borradores de débito automático, para que impacten al confirmarlos).
 * - Ajustar deuda de tarjetas para que el disponible coincida.
 * - Resolver conciliaciones abiertas de esas cuentas/tarjetas.
 *
 * Uso:
 *   node scripts/reconcile-2026-12-02.cjs            -> dry-run
 *   node scripts/reconcile-2026-12-02.cjs --apply    -> aplica
 *
 * Idempotente por IDs deterministas / valores esperados.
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

// Fin del 29/11/2026 en America/Asuncion: anterior a los borradores de débito automático.
const BALANCE_AS_OF = new Date(2026, 10, 29, 23, 59, 59, 999)
const TX_DATE = new Date(2026, 11, 2, 12, 0, 0, 0)
const DUPLICATE_TX_ID = 'eef33b35-246a-452a-b834-1298319fa395'


function cardDebt(transactions, cardId) {
  let charged = 0
  let paid = 0
  for (const tx of transactions) {
    if (tx.deletedAt || tx.status !== 'confirmed') continue
    if (tx.cardId !== cardId) continue
    const amt = Math.trunc(tx.amountMinor || 0)
    const fee = Math.trunc(tx.feeMinor || 0)
    switch (tx.type) {
      case 'expense':
        charged += amt
        break
      case 'withdrawal':
        charged += amt + fee
        break
      case 'income':
      case 'card_payment':
        paid += amt
        break
      case 'adjustment':
        charged += amt
        break
      default:
        break
    }
  }
  return { charged, paid, debt: charged - paid }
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
  const reconCol = h.collection('reconciliationItems')
  const cardCol = h.collection('cards')

  const [txSnap, cardSnap, accSnap, reconSnap] = await Promise.all([
    txCol.get(),
    cardCol.get(),
    accCol.get(),
    reconCol.get(),
  ])
  const txs = txSnap.docs.map((d) => ({ id: d.id, ...d.data() }))
  const cards = new Map(cardSnap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]))
  const accs = new Map(accSnap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]))
  const recons = new Map(reconSnap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]))

  const now = Timestamp.now()
  const ops = []
  const touchedIds = new Set()

  function planCardAdjustment({ cardId, desiredAvailable, txId, description, note }) {
    const card = cards.get(cardId)
    if (!card) throw new Error(`No existe tarjeta ${cardId}`)
    const limit = card.limitMinor
    const { debt } = cardDebt(txs, cardId)
    const desiredDebt = limit - desiredAvailable
    const delta = desiredDebt - debt
    console.log(`\n[${card.name}] limit=${limit} deuda_actual=${debt} disponible_actual=${limit - debt}`)
    console.log(`  deseado: disponible=${desiredAvailable} deuda=${desiredDebt} delta=${delta}`)
    touchedIds.add(cardId)
    if (delta === 0) {
      console.log('  [SKIP] ya conciliada')
      return
    }
    const existing = txs.find((t) => t.id === txId)
    if (existing) {
      const ok =
        existing.cardId === cardId &&
        existing.type === 'adjustment' &&
        existing.status === 'confirmed' &&
        !existing.deletedAt &&
        existing.currency === card.currency
      if (!ok) {
        throw new Error(`Ajuste existente ${txId} no coincide con la tarjeta/moneda esperada`)
      }
      // El ajuste ya existe. Si la deuda se movió por una edición menor (redondeo
      // de cuotas), se corrige el mismo ajuste. Si el desvío es grande, se aborta
      // para no enmascarar movimientos nuevos.
      if (Math.abs(delta) > 100) {
        throw new Error(
          `Ajuste existente ${txId} y desvío grande (${delta}); revisar antes de sobrescribir`,
        )
      }
      const newAmount = existing.amountMinor + delta
      console.log(`  [UPDATE] ajuste existente ${txId}: ${existing.amountMinor} -> ${newAmount}`)
      ops.push({
        type: 'update',
        ref: txCol.doc(txId),
        data: {
          amountMinor: newAmount,
          baseAmountMinor: newAmount,
          updatedAt: now,
          updatedBy: OWNER_UID,
        },
      })
      return
    }
    console.log(`  [ADD] ${txId} adjustment ${delta} ${card.currency}`)
    ops.push({
      type: 'set',
      ref: txCol.doc(txId),
      data: {
        householdId: HID,
        type: 'adjustment',
        date: Timestamp.fromDate(TX_DATE),
        amountMinor: delta,
        currency: card.currency,
        baseAmountMinor: delta,
        fxRate: 1,
        categoryId: null,
        accountId: null,
        toAccountId: null,
        toAmountMinor: null,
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
        notes: note,
        deletedAt: null,
        deletedBy: null,
        createdAt: now,
        updatedAt: now,
        updatedBy: OWNER_UID,
        description,
      },
    })
  }

  function planAccountAnchor(accId, wantMinor, desiredLabel) {
    const acc = accs.get(accId)
    if (!acc) throw new Error(`No existe cuenta ${accId}`)
    const curAsOf = acc.balanceAsOf && acc.balanceAsOf.toDate ? acc.balanceAsOf.toDate().getTime() : null
    const same = acc.initialBalanceMinor === wantMinor && curAsOf === BALANCE_AS_OF.getTime()
    console.log(`\n[${acc.name}] actual initial=${acc.initialBalanceMinor} ${acc.currency} asOf=${curAsOf ? new Date(curAsOf).toISOString() : 'null'}`)
    console.log(`  deseado: inicial=${wantMinor} ${acc.currency} (saldo actual ${desiredLabel}) asOf=${BALANCE_AS_OF.toISOString()}`)
    touchedIds.add(accId)
    if (same) {
      console.log('  [SKIP] ya aplicado')
      return
    }
    console.log('  [UPDATE] ancla de saldo')
    ops.push({
      type: 'update',
      ref: accCol.doc(accId),
      data: {
        initialBalanceMinor: wantMinor,
        balanceAsOf: Timestamp.fromDate(BALANCE_AS_OF),
        updatedAt: now,
        updatedBy: OWNER_UID,
      },
    })
  }

  function planSoftDelete(txId, reason) {
    const tx = txs.find((t) => t.id === txId)
    if (!tx) throw new Error(`No existe transacción ${txId}`)
    console.log(`\n[${tx.description}] ${tx.type} ${tx.amountMinor} ${tx.currency} deletedAt=${tx.deletedAt ? 'si' : 'no'}`)
    console.log(`  motivo: ${reason}`)
    if (tx.deletedAt) {
      console.log('  [SKIP] ya eliminado')
      return
    }
    console.log('  [SOFT-DELETE]')
    ops.push({
      type: 'update',
      ref: txCol.doc(txId),
      data: {
        deletedAt: now,
        deletedBy: OWNER_UID,
        updatedAt: now,
        updatedBy: OWNER_UID,
      },
    })
    ops.push({
      type: 'set',
      ref: txCol.doc(txId).collection('audit').doc(),
      data: {
        action: 'deleted',
        by: OWNER_UID,
        byName: OWNER_NAME.slice(0, 120),
        at: now,
        summary: reason.slice(0, 500),
        changes: null,
      },
    })
  }

  // --- Duplicado ---
  planSoftDelete(
    DUPLICATE_TX_ID,
    'Movimiento duplicado: el mismo pago de G. 1.767.000 del 01/12 está registrado como gasto "Cuevas Hermanos - Cuota" y como pago del préstamo Vehículo.',
  )

  // --- Cuentas (saldo actual informado; inicial recalculado desde el ancla) ---
  planAccountAnchor('acc_itau', 429_844, 'G. 1.000.000')
  planAccountAnchor('acc_ontop', 1_176, 'USD 11,76')
  planAccountAnchor('acc_takenos', 67_160, 'USD 0,00')
  planAccountAnchor('acc_sudameris', 696, 'G. 696')
  planAccountAnchor('acc_efectivo', 100_000, 'G. 150.000')


  // --- Tarjetas (disponible informado) ---
  planCardAdjustment({
    cardId: 'card_mc_sudameris',
    desiredAvailable: 293_412,
    txId: 'tx_2026-12-02_ajuste_disponible_mc_sudameris',
    description: 'Ajuste conciliación disponible Mastercard Sudameris',
    note:
      'Ajuste confirmado para que el disponible coincida con el informado por el usuario (G. 293.412, límite G. 6.000.000) al 02/12/2026.',
  })

  planCardAdjustment({
    cardId: 'card_coop_ypac',
    desiredAvailable: 679_598,
    txId: 'tx_2026-12-02_ajuste_disponible_visa_coop',
    description: 'Ajuste conciliación disponible Visa Cooperativa Ypacaraí',
    note:
      'Ajuste confirmado para que el disponible coincida con el informado por el usuario (G. 679.598, límite G. 4.000.000) al 02/12/2026, incluyendo el pago de G. 500.000 del día.',
  })

  planCardAdjustment({
    cardId: 'card_caja_mutual',
    desiredAvailable: 5_000_000,
    txId: 'tx_2026-12-02_ajuste_disponible_caja_mutual',
    description: 'Ajuste conciliación disponible Mastercard Caja Mutual',
    note:
      'Ajuste confirmado para que el disponible coincida con el informado por el usuario (G. 5.000.000, límite G. 5.000.000) al 02/12/2026.',
  })

  // --- Conciliaciones abiertas de los ítems tocados ---
  for (const recon of recons.values()) {
    if (recon.status !== 'open') continue
    if (!recon.referenceId || !touchedIds.has(recon.referenceId)) continue
    console.log(`\n[${recon.id}] OPEN -> RESOLVED (${recon.title})`)
    ops.push({
      type: 'update',
      ref: reconCol.doc(recon.id),
      data: {
        status: 'resolved',
        resolvedAt: now,
        resolvedBy: OWNER_UID,
        updatedAt: now,
        updatedBy: OWNER_UID,
      },
    })
  }

  console.log(`\nTotal operaciones: ${ops.length}`)
  if (!apply) {
    console.log('Dry-run: no se escribieron cambios. Ejecutá con --apply para aplicar.')
    return
  }
  if (ops.length === 0) {
    console.log('Nada que aplicar.')
    return
  }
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

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
