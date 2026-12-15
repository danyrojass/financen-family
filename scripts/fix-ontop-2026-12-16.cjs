/** Corrige Ontop: el fee de USD 2 se cobró dejando Ontop en 0. */
const path = require('node:path')
const fs = require('node:fs')
const { createRequire } = require('node:module')
const ROOT = path.resolve(__dirname, '..')
const req = createRequire(path.join(ROOT, 'functions/package.json'))
const { initializeApp, cert, getApps } = req('firebase-admin/app')
const { getFirestore, Timestamp } = req('firebase-admin/firestore')
const HID = '497e6594-dfbe-49a4-a2a3-cb34604e4610'
const OWNER_UID = 'FcRxr3GQSqNyrZtmcPYAJv37fXg1'
const OWNER_NAME = 'Daniel Rojas'

async function main() {
  const apply = process.argv.includes('--apply')
  console.log(apply ? 'APLICAR' : 'DRY-RUN')
  if (!getApps().length) initializeApp({ credential: cert(JSON.parse(fs.readFileSync(path.join(ROOT, 'financen-family.json'), 'utf8'))) })
  const db = getFirestore()
  const h = db.collection('households').doc(HID)
  const now = Timestamp.now()
  const txCol = h.collection('transactions')
  const toDelete = ['tx_2026-12-16_ontop_comision_omision', 'tx_2026-12-16_ontop_takenos_6899']
  for (const id of toDelete) {
    const ref = txCol.doc(id)
    const snap = await ref.get()
    if (!snap.exists || snap.data().deletedAt) { console.log('[SKIP]', id); continue }
    console.log('[SOFT-DELETE]', id)
    if (!apply) continue
    await ref.update({ deletedAt: now, deletedBy: OWNER_UID, updatedAt: now, updatedBy: OWNER_UID })
    await ref.collection('audit').add({ action: 'deleted', by: OWNER_UID, byName: OWNER_NAME.slice(0,120), at: now, summary: 'Corrección: el fee de USD 2 dejó Ontop en 0 junto con la transferencia total.', changes: null })
  }
  if (!apply) return
  // Crear: gasto USD 2 desde Ontop, y transferencia de USD 68.99 Ontop→Takenos (deja Ontop 1176+5723-200-6899 = 0). Sí, eso es lo que pasó: perdió 2 de fee + transferió 68.99 => salió 70.99 pero solo tenía 68.99? No. Mejor: tenía 68.99, le cobraron 2 de comisión (saldo queda negativo, pero en la práctica se lo debitaron) y envió lo que pudo a Takenos = 66.99. Pero el usuario dijo "me transferí todo lo que tenía a takenos, se me debitó 2 usd por omisión" — así que el total debitado fue todo su saldo + 2 de fee? Eso es raro. Pero lo más directo: Ontop final 0, Takenos recibió 66.99 USD. Déjame calcular: 68.99 (tenía) - 2 (fee) = 66.99 que llegaron a Takenos. Sí.
  console.log('Creando correcciones...')
  const fxUsd = 6089.39
  const txs = [
    { id: 'tx_2026-12-16_ontop_comision_omision_v2', type: 'expense', desc: 'Comisión por omisión (Ontop)', amountMinor: 200, currency: 'USD', fxRate: fxUsd, accountId: 'acc_ontop', categoryId: 'ku65cMtSKb8ZWLo4gdrE', notes: 'USD 2.00.' },
    { id: 'tx_2026-12-16_ontop_takenos_6699', type: 'transfer', desc: 'Ontop → Takenos (saldo neto)', amountMinor: 6699, currency: 'USD', fxRate: fxUsd, accountId: 'acc_ontop', toAccountId: 'acc_takenos', toAmountMinor: 6699, notes: '68.99 - 2.00 fee = 66.99 USD.' },
  ]
  for (const t of txs) {
    const ref = txCol.doc(t.id)
    const snap = await ref.get()
    if (snap.exists && !snap.data().deletedAt) { console.log('[SKIP exists]', t.id); continue }
    const doc = { householdId: HID, type: t.type, date: Timestamp.fromDate(new Date(2026,11,16,0,0,0,0)), description: t.desc, amountMinor: t.amountMinor, currency: t.currency, baseAmountMinor: Math.round(t.amountMinor*t.fxRate), fxRate: t.fxRate, categoryId: t.categoryId||null, accountId: t.accountId||null, toAccountId: t.toAccountId||null, toAmountMinor: t.toAmountMinor||null, cardId: null, loanId: null, commitmentId: null, principalMinor: null, interestMinor: null, feeMinor: null, installmentPlanId: null, installmentIndex: null, installmentCount: null, createdBy: OWNER_UID, createdByName: OWNER_NAME, entryMethod: 'manual', status: 'confirmed', recurringId: null, rawTranscript: null, confidence: null, notes: t.notes||null, deletedAt: null, deletedBy: null, updatedAt: now, updatedBy: OWNER_UID, createdAt: now }
    await ref.set(doc)
    await ref.collection('audit').add({ action: 'created', by: OWNER_UID, byName: OWNER_NAME.slice(0,120), at: now, summary: 'Corrección conciliación Ontop/Takenos 16/12.', changes: null })
    console.log('[ADD]', t.id)
  }
  console.log('Hecho.')
}
main().catch(e=>{console.error(e);process.exit(1)})