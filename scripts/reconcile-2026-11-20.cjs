/**
 * Conciliación puntual 2026-11-20:
 * - Mastercard Sudameris: ajustar deuda para disponible informado G. 1.608.983
 * - Visa Cooperativa: ajustar deuda para disponible informado G. 333.949
 * - Ontop: anclar saldo a USD 113,70 (19/11 cierre) y Ontop Funds a USD 0
 *
 * Uso:
 *   node scripts/reconcile-2026-11-20.cjs            -> dry-run
 *   node scripts/reconcile-2026-11-20.cjs --apply    -> aplica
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

// Cierre 19/11/2026 America/Asuncion (UTC-3) => 2026-11-20T02:59:59.999Z
const BALANCE_AS_OF = new Date('2026-11-20T02:59:59.999Z')
const TX_DATE = new Date('2026-11-20T12:00:00.000Z')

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

  function planCardAdjustment({ cardId, desiredAvailable, txId, description, note }) {
    const card = cards.get(cardId)
    if (!card) throw new Error(`No existe tarjeta ${cardId}`)
    const limit = card.limitMinor
    const { debt } = cardDebt(txs, cardId)
    const desiredDebt = limit - desiredAvailable
    const delta = desiredDebt - debt
    const existing = txs.find((t) => t.id === txId)
    console.log(`\n[${card.name}] limit=${limit} deuda_actual=${debt} disponible_actual=${limit - debt}`)
    console.log(`  deseado: disponible=${desiredAvailable} deuda=${desiredDebt} delta=${delta}`)
    if (delta === 0) {
      console.log(`  [SKIP] ya conciliada`)
      return
    }
    if (existing) {
      const ok =
        existing.cardId === cardId &&
        existing.type === 'adjustment' &&
        existing.status === 'confirmed' &&
        !existing.deletedAt &&
        existing.amountMinor === delta &&
        existing.currency === card.currency
      if (ok) {
        console.log(`  [SKIP] ajuste ${txId} ya existe con monto correcto`)
        return
      }
      throw new Error(
        `Ajuste existente ${txId} difiere (monto ${existing.amountMinor} vs ${delta}); no se sobrescribe`,
      )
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

  planCardAdjustment({
    cardId: 'card_mc_sudameris',
    desiredAvailable: 1608983,
    txId: 'tx_2026-11-20_ajuste_disponible_mc_sudameris',
    description: 'Ajuste conciliación disponible Mastercard Sudameris',
    note:
      'Ajuste provisional para conciliar disponible informado (G. 1.608.983, límite G. 6.000.000) al 20/11/2026. Movimientos correctos según usuario; diferencia pendiente de validar contra extracto.',
  })

  planCardAdjustment({
    cardId: 'card_coop_ypac',
    desiredAvailable: 333949,
    txId: 'tx_2026-11-20_ajuste_disponible_visa_coop',
    description: 'Ajuste conciliación disponible Visa Cooperativa Ypacaraí',
    note:
      'Ajuste provisional para conciliar disponible informado (G. 333.949, límite G. 4.000.000) al 20/11/2026. Pendiente de conciliar con extracto.',
  })

  // Ontop accounts
  const asOfTs = Timestamp.fromDate(BALANCE_AS_OF)
  function planAccountAnchor(accId, wantMinor, label) {
    const acc = accs.get(accId)
    if (!acc) throw new Error(`No existe cuenta ${accId}`)
    const curAsOf = acc.balanceAsOf && acc.balanceAsOf.toDate ? acc.balanceAsOf.toDate().getTime() : null
    const same =
      acc.initialBalanceMinor === wantMinor &&
      curAsOf === BALANCE_AS_OF.getTime()
    console.log(`\n[${acc.name}] actual initial=${acc.initialBalanceMinor} ${acc.currency} asOf=${curAsOf ? new Date(curAsOf).toISOString() : 'null'}`)
    console.log(`  deseado: initial=${wantMinor} ${acc.currency} asOf=${BALANCE_AS_OF.toISOString()} (${label})`)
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
        balanceAsOf: asOfTs,
        updatedAt: now,
        updatedBy: OWNER_UID,
      },
    })
  }

  planAccountAnchor('acc_ontop', 11370, 'USD 113,70')
  planAccountAnchor('acc_ontop_funds', 0, 'USD 0,00')

  // Resolve ontop provisional recon if open
  const ontopRecon = recons.get('recon_ontop_provisional')
  if (ontopRecon && ontopRecon.status === 'open') {
    console.log('\n[recon_ontop_provisional] OPEN -> RESOLVED (saldo conciliado por usuario 20/11)')
    ops.push({
      type: 'update',
      ref: reconCol.doc('recon_ontop_provisional'),
      data: {
        status: 'resolved',
        resolvedAt: now,
        resolvedBy: OWNER_UID,
        updatedAt: now,
        updatedBy: OWNER_UID,
        detail:
          (ontopRecon.detail || '') +
          ' | Conciliado 20/11/2026: usuario informó saldo Ontop USD 113,70 y Ontop Funds USD 0,00 (fondos transferidos a Ontop).',
      },
    })
  } else if (ontopRecon) {
    console.log(`\n[recon_ontop_provisional] status=${ontopRecon.status} (sin cambios)`)
  } else {
    console.log('\n[recon_ontop_provisional] no existe')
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
