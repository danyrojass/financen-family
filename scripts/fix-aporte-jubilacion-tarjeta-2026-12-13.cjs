/**
 * Aporte jubilación privada Caja Mutual: pasa a pagarse con la tarjeta Caja Mutual.
 *
 * La regla debitaba la cuenta Itaú (`acc_itau`). Desde el próximo vencimiento el
 * aporte se financia con la tarjeta `card_caja_mutual`: sube la deuda de la
 * tarjeta y la cuenta de ahorro `acc_jubilacion_caja_mutual` sigue creciendo.
 *
 * Uso:
 *   node scripts/fix-aporte-jubilacion-tarjeta-2026-12-13.cjs            -> dry-run
 *   node scripts/fix-aporte-jubilacion-tarjeta-2026-12-13.cjs --apply    -> aplica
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
const RULE_ID = 'rec_jubilacion_caja_mutual'
const CARD_ID = 'card_caja_mutual'
const FROM_ACCOUNT_ID = 'acc_itau'
const TO_ACCOUNT_ID = 'acc_jubilacion_caja_mutual'
const AMOUNT_MINOR = 565_000
const NOTES =
  'Aporte jubilatorio (ahorro, no consumo). Se paga con la tarjeta Caja Mutual: sube la deuda de la tarjeta y el ahorro acumulado. Acumulado G. 8.891.204.'

async function main() {
  const apply = process.argv.includes('--apply')
  console.log(`Modo: ${apply ? 'APLICAR' : 'DRY-RUN'}`)

  if (!getApps().length) {
    initializeApp({ credential: cert(JSON.parse(fs.readFileSync(SERVICE_ACCOUNT, 'utf8'))) })
  }
  const db = getFirestore()
  const ref = db.collection('households').doc(HID).collection('recurring').doc(RULE_ID)
  const snapshot = await ref.get()
  if (!snapshot.exists) throw new Error(`No existe la regla ${RULE_ID}`)
  const rule = snapshot.data()

  if (rule.type !== 'savings_contribution') {
    throw new Error(`La regla no es un aporte a ahorro (type=${rule.type})`)
  }
  if (rule.amountMinor !== AMOUNT_MINOR || rule.toAccountId !== TO_ACCOUNT_ID) {
    throw new Error('La regla no coincide con el aporte jubilación esperado')
  }

  if (rule.cardId === CARD_ID && rule.accountId === null) {
    console.log('La regla ya se paga con la tarjeta Caja Mutual. Nada que hacer.')
    return
  }
  if (rule.accountId !== FROM_ACCOUNT_ID) {
    throw new Error(`Origen inesperado: ${rule.accountId}`)
  }

  const now = Timestamp.now()
  console.log(
    `[UPDATE] ${rule.name}: origen ${rule.accountId} -> tarjeta ${CARD_ID} (G. ${AMOUNT_MINOR.toLocaleString('es-PY')})`,
  )

  if (!apply) {
    console.log('\nDry-run: no se escribieron cambios. Ejecutá con --apply para aplicar.')
    return
  }

  await ref.update({
    accountId: null,
    cardId: CARD_ID,
    notes: NOTES,
    updatedAt: now,
    updatedBy: OWNER_UID,
  })
  console.log('Aplicado OK.')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
