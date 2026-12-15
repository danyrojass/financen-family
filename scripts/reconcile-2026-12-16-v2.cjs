/**
 * Conciliación 16/12/2026 (v2, corrección de FX en USD)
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
const fxUsd = 6089.39

const day = (m, d, hour = 0) => new Date(2026, m - 1, d, hour, 0, 0, 0)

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

async function main() {
  const apply = process.argv.includes('--apply')
  console.log(`Modo: ${apply ? 'APLICAR' : 'DRY-RUN'}`)
  if (!getApps().length) initializeApp({ credential: cert(JSON.parse(fs.readFileSync(SERVICE_ACCOUNT, 'utf8'))) })
  const db = getFirestore()
  const h = db.collection('households').doc(HID)
  const txCol = h.collection('transactions')
  const accCol = h.collection('accounts')
  const [txSnap, accSnap] = await Promise.all([txCol.get(), accCol.get()])
  const txs = txSnap.docs.map((d) => ({ id: d.id, ...d.data() }))
  const accs = new Map(accSnap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]))

  const ef = accountBalance(accs, txs, 'acc_efectivo')
  const itau = accountBalance(accs, txs, 'acc_itau')
  const ontop = accountBalance(accs, txs, 'acc_ontop')
  const takenos = accountBalance(accs, txs, 'acc_takenos')
  console.log(`Efectivo:${ef.current} Itaú:${itau.current} Ontop:${ontop.current} Takenos:${takenos.current}`)

  if (ef.current !== 310_000) throw new Error(`Efectivo inesperado: ${ef.current}`)
  if (itau.current !== 1_073_956) throw new Error(`Itaú inesperado: ${itau.current}`)
  if (ontop.current !== 6899) throw new Error(`Ontop inesperado: ${ontop.current}`)
  if (takenos.current !== 0) throw new Error(`Takenos inesperado: ${takenos.current}`)

  const now = Timestamp.now()
  const ops = []

  function baseTxDoc({ type, date, description, amountMinor, currency = 'PYG', fxRate, accountId = null, toAccountId = null, toAmountMinor = null, categoryId = null, notes = null }) {
    const isPyg = currency === 'PYG'
    const rate = fxRate ?? (isPyg ? 1 : undefined)
    const baseAmountMinor = isPyg ? amountMinor : Math.round(amountMinor * (rate || 1))
    return {
      householdId: HID, type, date: Timestamp.fromDate(date), description, amountMinor, currency,
      baseAmountMinor, fxRate: rate ?? 1, categoryId, accountId, toAccountId, toAmountMinor,
      cardId: null, loanId: null, commitmentId: null, principalMinor: null, interestMinor: null, feeMinor: null,
      installmentPlanId: null, installmentIndex: null, installmentCount: null,
      createdBy: OWNER_UID, createdByName: OWNER_NAME, entryMethod: 'manual', status: 'confirmed',
      recurringId: null, rawTranscript: null, confidence: null, notes, deletedAt: null, deletedBy: null,
      updatedAt: now, updatedBy: OWNER_UID, createdAt: now,
    }
  }

  function createTx(id, doc, summary) {
    if (txs.find((t) => t.id === id && !t.deletedAt)) { console.log(`[SKIP] ${id}`); return }
    console.log(`[ADD] ${doc.description} ${doc.amountMinor} ${doc.currency} (${id})`)
    ops.push({ type: 'set', ref: txCol.doc(id), data: doc })
    ops.push({ type: 'set', ref: txCol.doc(id).collection('audit').doc(), data: { action: 'created', by: OWNER_UID, byName: OWNER_NAME.slice(0,120), at: now, summary: summary.slice(0,500), changes: null } })
  }

  console.log('\n--- Efectivo ---')
  createTx('tx_2026-12-16_efectivo_desayuno', baseTxDoc({ type: 'expense', date: day(12,16), description: 'Desayuno', amountMinor: 10_000, accountId: 'acc_efectivo', categoryId: 'hAaEQhUjIGfARRNOwnfi' }), 'Desayuno 16/12.')
  createTx('tx_2026-12-16_efectivo_bolt', baseTxDoc({ type: 'expense', date: day(12,16), description: 'Bolt', amountMinor: 40_000, accountId: 'acc_efectivo', categoryId: 'jplbDPu78JfYtRLq4emV' }), 'Bolt 16/12.')

  console.log('\n--- Itaú ---')
  createTx('tx_2026-12-16_itau_selene', baseTxDoc({ type: 'expense', date: day(12,16), description: 'Ayuda Baby Shower (Selene)', amountMinor: 150_000, accountId: 'acc_itau', categoryId: 'Vu1KLo0bAF5hZctj7XuP', notes: 'Transferencia a Selene' }), 'Ayuda Selene 16/12.')
  createTx('tx_2026-12-16_itau_gimnasio', baseTxDoc({ type: 'expense', date: day(12,16), description: 'Gimnasio (1 día)', amountMinor: 20_000, accountId: 'acc_itau', categoryId: 'ebr3KfiUu6HY8MV14wji' }), 'Gimnasio 16/12.')
  createTx('tx_2026-12-16_itau_ajuste_54000', baseTxDoc({ type: 'adjustment', date: day(12,16), description: 'Ajuste conciliación Itaú', amountMinor: -54_000, accountId: 'acc_itau', notes: 'Ajuste informado por el usuario para cerrar en 809.956.' }), 'Ajuste Itaú -54k.')

  console.log('\n--- Mango ---')
  const mangoId = 'acc_mango_tu_financiera'
  if (accs.has(mangoId)) console.log('[SKIP] cuenta mango existe')
  else {
    console.log('[ADD] cuenta Mango (Tu Financiera)')
    ops.push({ type: 'set', ref: accCol.doc(mangoId), data: { name: 'Mango (Tu Financiera)', type: 'bank', currency: 'PYG', initialBalanceMinor: 0, includeInAvailable: true, ownerId: null, isActive: true, sortOrder: 70, notes: 'Peluquería y tatuaje. 250k previos + 40k Itaú 16/12.', createdAt: now, updatedAt: now, updatedBy: OWNER_UID } })
    ops.push({ type: 'set', ref: accCol.doc(mangoId).collection('audit').doc(), data: { action: 'created', by: OWNER_UID, byName: OWNER_NAME.slice(0,120), at: now, summary: 'Cuenta Mango creada.', changes: null } })
  }
  createTx('tx_2026-12-16_itau_mango_40000', baseTxDoc({ type: 'transfer', date: day(12,16), description: 'Itaú → Mango (Tu Financiera)', amountMinor: 40_000, accountId: 'acc_itau', toAccountId: mangoId, toAmountMinor: 40_000 }), 'Itaú→Mango 40k.')
  createTx('tx_2026-12-16_mango_ajuste_inicial', baseTxDoc({ type: 'adjustment', date: day(12,16), description: 'Ajuste saldo inicial Mango', amountMinor: 250_000, accountId: mangoId, notes: 'Saldo previo informado.' }), 'Mango ajuste inicial 250k.')

  console.log('\n--- Ontop/Takenos ---')
  createTx('tx_2026-12-16_ontop_comision_omision', baseTxDoc({ type: 'expense', date: day(12,16), description: 'Comisión por omisión (Ontop)', amountMinor: 200, currency: 'USD', fxRate: fxUsd, accountId: 'acc_ontop', categoryId: 'ku65cMtSKb8ZWLo4gdrE', notes: 'USD 2.00.' }), 'Fee Ontop 2 USD.')
  createTx('tx_2026-12-16_ontop_takenos_6899', baseTxDoc({ type: 'transfer', date: day(12,16), description: 'Ontop → Takenos (saldo total)', amountMinor: 6899, currency: 'USD', fxRate: fxUsd, accountId: 'acc_ontop', toAccountId: 'acc_takenos', toAmountMinor: 6899 }), 'Ontop→Takenos 68.99 USD.')

  console.log(`\nTotal ops: ${ops.length}`)
  if (!apply) { console.log('Dry-run.'); return }
  let batch = db.batch(), n = 0
  for (const op of ops) { batch.set(op.ref, op.data); n++; if (n===450){await batch.commit(); batch=db.batch(); n=0} }
  if (n>0) await batch.commit()
  console.log('Aplicado OK.')
}
main().catch((e)=>{console.error(e);process.exit(1)})
