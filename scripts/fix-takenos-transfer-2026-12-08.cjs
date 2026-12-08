/**
 * Corrección 2026-12-08: transferencia Takenos -> Itaú registrada en PYG.
 *
 * La cuenta Takenos es USD, pero el movimiento se cargó como PYG 18.102.316
 * (moneda base). El motor de saldos restaba ese importe al saldo USD y dejaba
 * Takenos en -USD 177.916,47.
 *
 * El usuario transfirió todo el saldo de Takenos a Itaú. Se corrige el importe
 * de origen a USD 3.106,69 (el saldo disponible al momento) manteniendo el
 * importe acreditado en Itaú (G. 18.102.316).
 *
 * Uso:
 *   node scripts/fix-takenos-transfer-2026-12-08.cjs            -> dry-run
 *   node scripts/fix-takenos-transfer-2026-12-08.cjs --apply    -> aplica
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
const TX_ID = '16d0a452-7c47-43ee-9da1-92e37f5d4e2f'
const EXPECTED_SOURCE_MINOR = 310_669 // USD 3.106,69: saldo de Takenos antes de la transferencia
const EXPECTED_ACCREDITED_MINOR = 18_102_316 // G. 18.102.316 acreditados en Itaú

function accountDelta(txs, accId, cutoffMs, excludeId) {
  let delta = 0
  for (const tx of txs) {
    if (tx.id === excludeId) continue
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
  const [txDoc, txSnap, accSnap, hhDoc] = await Promise.all([
    h.collection('transactions').doc(TX_ID).get(),
    h.collection('transactions').get(),
    h.collection('accounts').get(),
    h.get(),
  ])
  if (!txDoc.exists) throw new Error(`No existe la transacción ${TX_ID}`)
  const tx = { id: txDoc.id, ...txDoc.data() }
  const txs = txSnap.docs.map((d) => ({ id: d.id, ...d.data() }))
  const accs = new Map(accSnap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]))
  const usdRate = hhDoc.data().fxRates?.USD
  if (!usdRate || usdRate <= 0) throw new Error('Falta fxRates.USD en el hogar')

  console.log('\n[Actual]')
  console.log(
    JSON.stringify({
      description: tx.description,
      type: tx.type,
      amountMinor: tx.amountMinor,
      currency: tx.currency,
      toAmountMinor: tx.toAmountMinor,
      baseAmountMinor: tx.baseAmountMinor,
      fxRate: tx.fxRate,
      accountId: tx.accountId,
      toAccountId: tx.toAccountId,
      deletedAt: tx.deletedAt ? 'si' : null,
    }),
  )

  const takenos = accs.get('acc_takenos')
  const itau = accs.get('acc_itau')
  const beforeCutoff = takenos.balanceAsOf?.toDate?.().getTime() ?? 0
  const itauCutoff = itau.balanceAsOf?.toDate?.().getTime() ?? 0
  const takenosBefore = takenos.initialBalanceMinor + accountDelta(txs, 'acc_takenos', beforeCutoff, TX_ID)
  const itauBefore = itau.initialBalanceMinor + accountDelta(txs, 'acc_itau', itauCutoff, TX_ID)
  console.log(`\nTakenos antes de la transferencia: ${takenosBefore} USD minor`)
  console.log(`Itaú sin la transferencia: ${itauBefore} PYG`)

  if (tx.type !== 'transfer' || tx.accountId !== 'acc_takenos' || tx.toAccountId !== 'acc_itau') {
    throw new Error('La transacción no es la transferencia Takenos -> Itaú esperada')
  }
  if (takenosBefore !== EXPECTED_SOURCE_MINOR) {
    throw new Error(`Saldo previo de Takenos inesperado: ${takenosBefore} vs ${EXPECTED_SOURCE_MINOR}`)
  }
  if (Math.trunc(tx.toAmountMinor ?? 0) !== EXPECTED_ACCREDITED_MINOR) {
    throw new Error(`Importe acreditado en Itaú inesperado: ${tx.toAmountMinor}`)
  }

  const desired = {
    amountMinor: EXPECTED_SOURCE_MINOR,
    currency: 'USD',
    baseAmountMinor: Math.round((EXPECTED_SOURCE_MINOR * usdRate) / 100),
    fxRate: usdRate,
    toAmountMinor: EXPECTED_ACCREDITED_MINOR,
  }
  console.log('\n[Deseado]')
  console.log(JSON.stringify(desired))

  const same =
    tx.amountMinor === desired.amountMinor &&
    tx.currency === desired.currency &&
    tx.baseAmountMinor === desired.baseAmountMinor &&
    tx.fxRate === desired.fxRate &&
    Math.trunc(tx.toAmountMinor ?? 0) === desired.toAmountMinor &&
    !tx.deletedAt
  if (same) {
    console.log('\n[SKIP] La transferencia ya está corregida')
    return
  }

  console.log('\n[UPDATE] Corregir importe de origen y moneda')
  if (!apply) {
    console.log('Dry-run: no se escribieron cambios. Ejecutá con --apply para aplicar.')
    return
  }

  const now = Timestamp.now()
  const batch = db.batch()
  batch.update(h.collection('transactions').doc(TX_ID), {
    ...desired,
    updatedAt: now,
    updatedBy: OWNER_UID,
  })
  batch.set(h.collection('transactions').doc(TX_ID).collection('audit').doc(), {
    action: 'updated',
    by: OWNER_UID,
    byName: OWNER_NAME.slice(0, 120),
    at: now,
    summary:
      'Transferencia Takenos -> Itaú corregida: el importe de origen se cargó en PYG y la cuenta es USD; ahora USD 3.106,69 (G. 18.102.316 acreditados en Itaú).',
    changes: null,
  })
  await batch.commit()

  const afterSnap = await h.collection('transactions').get()
  const after = afterSnap.docs.map((d) => ({ id: d.id, ...d.data() }))
  const takenosCurrent = takenos.initialBalanceMinor + accountDelta(after, 'acc_takenos', beforeCutoff, null)
  const itauCurrent = itau.initialBalanceMinor + accountDelta(after, 'acc_itau', itauCutoff, null)
  console.log(`\nTakenos después: ${takenosCurrent} USD minor (esperado 0)`)
  console.log(`Itaú después: ${itauCurrent} PYG`)
  if (takenosCurrent !== 0) throw new Error(`Takenos no quedó en 0: ${takenosCurrent}`)
  console.log('Aplicado OK.')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
