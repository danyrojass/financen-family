/**
 * Conciliación BNF 2026-12-02:
 * - El usuario transfirió el saldo de BNF a Itaú; BNF queda en G. 0.
 * - Ancla el saldo al cierre del 29/11/2026 (mismo corte que las demás cuentas),
 *   recalculando el saldo inicial para que el saldo actual sea 0.
 * - Itaú no se toca: sigue en G. 1.000.000.
 *
 * Uso:
 *   node scripts/reconcile-bnf-2026-12-02.cjs            -> dry-run
 *   node scripts/reconcile-bnf-2026-12-02.cjs --apply    -> aplica
 *
 * Idempotente por valores esperados.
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
const ACC_ID = 'acc_bnf'
const DESIRED_CURRENT = 0
const ITAU_DESIRED_CURRENT = 1_000_000

// Fin del 29/11/2026 en America/Asuncion (mismo corte que la conciliación del 02/12).
const BALANCE_AS_OF = new Date(2026, 10, 29, 23, 59, 59, 999)

function accountDelta(txs, accId, cutoffMs) {
  let delta = 0
  for (const tx of txs) {
    if (tx.deletedAt || tx.status !== 'confirmed') continue
    const at = tx.date?.toDate?.()
    if (!at || at.getTime() <= cutoffMs) continue
    const dest = tx.toAmountMinor ?? tx.amountMinor
    switch (tx.type) {
      case 'expense':
        if (!tx.cardId && tx.accountId === accId) delta -= Math.trunc(tx.amountMinor || 0)
        break
      case 'income':
        if (!tx.cardId && tx.accountId === accId) delta += Math.trunc(tx.amountMinor || 0)
        break
      case 'transfer':
      case 'savings_contribution':
      case 'savings_withdrawal':
        if (tx.accountId === accId) delta -= Math.trunc(tx.amountMinor || 0)
        if (tx.toAccountId === accId) delta += Math.trunc(dest || 0)
        break
      case 'withdrawal':
        if (tx.toAccountId === accId) delta += Math.trunc(dest || 0)
        break
      case 'card_payment':
      case 'loan_payment':
        if (tx.accountId === accId) delta -= Math.trunc(tx.amountMinor || 0)
        break
      case 'adjustment':
        if (!tx.cardId && tx.accountId === accId) delta += Math.trunc(tx.amountMinor || 0)
        break
      default:
        break
    }
  }
  return delta
}

async function main() {
  const apply = process.argv.includes('--apply')
  console.log(`Modo: ${apply ? 'APLICAR' : 'DRY-RUN'}`)

  if (!getApps().length) {
    initializeApp({ credential: cert(JSON.parse(fs.readFileSync(SERVICE_ACCOUNT, 'utf8'))) })
  }
  const db = getFirestore()
  const h = db.collection('households').doc(HID)
  const [txSnap, accSnap, reconSnap] = await Promise.all([
    h.collection('transactions').get(),
    h.collection('accounts').get(),
    h.collection('reconciliationItems').get(),
  ])
  const txs = txSnap.docs.map((d) => ({ id: d.id, ...d.data() }))
  const accs = new Map(accSnap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]))
  const cutoffMs = BALANCE_AS_OF.getTime()
  const now = Timestamp.now()
  const ops = []

  const acc = accs.get(ACC_ID)
  if (!acc) throw new Error(`No existe la cuenta ${ACC_ID}`)
  const delta = accountDelta(txs, ACC_ID, cutoffMs)
  const desiredInitial = DESIRED_CURRENT - delta
  const current = acc.initialBalanceMinor + delta
  console.log(
    `\n[${acc.name}] inicial=${acc.initialBalanceMinor} delta_desde_29/11=${delta} saldo_actual=${current} ${acc.currency}`,
  )
  console.log(
    `  deseado: saldo_actual=${DESIRED_CURRENT} => inicial=${desiredInitial} asOf=${BALANCE_AS_OF.toISOString()}`,
  )

  const curAsOf = acc.balanceAsOf?.toDate?.().getTime() ?? null
  if (acc.initialBalanceMinor === desiredInitial && curAsOf === cutoffMs) {
    console.log('  [SKIP] ya conciliada')
  } else {
    console.log('  [UPDATE] ancla de saldo')
    ops.push({
      type: 'update',
      ref: h.collection('accounts').doc(ACC_ID),
      data: {
        initialBalanceMinor: desiredInitial,
        balanceAsOf: Timestamp.fromDate(BALANCE_AS_OF),
        updatedAt: now,
        updatedBy: OWNER_UID,
      },
    })
  }

  const itau = accs.get('acc_itau')
  if (!itau) throw new Error('No existe acc_itau')
  const itauCutoff = itau.balanceAsOf?.toDate?.().getTime() ?? 0
  const itauCurrent = itau.initialBalanceMinor + accountDelta(txs, 'acc_itau', itauCutoff)
  console.log(`\n[Itaú] saldo_actual=${itauCurrent} (esperado ${ITAU_DESIRED_CURRENT}, sin cambios)`)
  if (itauCurrent !== ITAU_DESIRED_CURRENT) {
    throw new Error(`Itaú cambió: ${itauCurrent} vs ${ITAU_DESIRED_CURRENT}; abortar`)
  }

  for (const d of reconSnap.docs) {
    const recon = { id: d.id, ...d.data() }
    if (recon.status !== 'open' || recon.referenceId !== ACC_ID) continue
    console.log(`\n[${recon.id}] OPEN -> RESOLVED (${recon.title})`)
    ops.push({
      type: 'update',
      ref: h.collection('reconciliationItems').doc(recon.id),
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
  const batch = db.batch()
  for (const op of ops) batch.update(op.ref, op.data)
  await batch.commit()
  console.log('Aplicado OK.')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
