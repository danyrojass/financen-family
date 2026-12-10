/**
 * Limpieza 2026-12-10: borradores de seguro duplicados.
 *
 * Estos borradores los generaron reglas mensuales, pero el cargo real ya está
 * registrado como movimiento confirmado. Si se confirman, la deuda de la
 * tarjeta cuenta el seguro dos veces.
 *
 *   - Seguro médico G. 1.312.900 (Visa Cooperativa) — borrador 01/12,
 *     cargo real confirmado el 10/12.
 *   - Seguro TC Sudameris G. 9.265 — borrador 30/11, cargo real confirmado el
 *     01/12 (la regla que lo generaba ya no existe: el borrador quedó huérfano).
 *
 * Uso:
 *   node scripts/dedupe-card-seguros-2026-12-10.cjs            -> dry-run
 *   node scripts/dedupe-card-seguros-2026-12-10.cjs --apply    -> aplica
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

const CASES = [
  {
    draftId: '1BUNEjF35fGgpN7zwctT',
    cardId: 'card_coop_ypac',
    description: 'Seguro médico',
    amountMinor: 1_312_900,
    confirmedId: '17c2a7f6-0051-4c4f-b4c0-64c5cdf5c771',
    reason:
      'Borrador duplicado: el cargo real del seguro médico (G. 1.312.900) ya está confirmado el 10/12 en la misma tarjeta.',
  },
  {
    draftId: '4iMwjulcmg56HygCc8Rv',
    cardId: 'card_mc_sudameris',
    description: 'Seguro TC Sudameris',
    amountMinor: 9_265,
    confirmedId: 'ce2c4714-0007-4d96-a200-b7920fce52fa',
    reason:
      'Borrador duplicado: el cargo real del seguro de la tarjeta (G. 9.265) ya está confirmado el 01/12 en la misma tarjeta.',
  },
]

async function main() {
  const apply = process.argv.includes('--apply')
  console.log(`Modo: ${apply ? 'APLICAR' : 'DRY-RUN'}`)

  if (!getApps().length) {
    initializeApp({ credential: cert(JSON.parse(fs.readFileSync(SERVICE_ACCOUNT, 'utf8'))) })
  }
  const db = getFirestore()
  const h = db.collection('households').doc(HID)
  const txCol = h.collection('transactions')
  const snap = await txCol.get()
  const byId = new Map(snap.docs.map((d) => [d.id, { id: d.id, ...d.data() }]))
  const now = Timestamp.now()
  const ops = []

  for (const item of CASES) {
    const draft = byId.get(item.draftId)
    const confirmed = byId.get(item.confirmedId)
    if (!draft) throw new Error(`No existe el borrador ${item.draftId}`)
    if (!confirmed) throw new Error(`No existe el cargo confirmado ${item.confirmedId}`)
    if (confirmed.deletedAt || confirmed.status !== 'confirmed') {
      throw new Error(`El cargo ${item.confirmedId} no está confirmado`)
    }
    if (
      confirmed.cardId !== item.cardId ||
      confirmed.amountMinor !== item.amountMinor ||
      confirmed.type !== 'expense'
    ) {
      throw new Error(`El cargo ${item.confirmedId} no coincide con el seguro esperado`)
    }
    if (
      draft.cardId !== item.cardId ||
      draft.amountMinor !== item.amountMinor ||
      draft.type !== 'expense'
    ) {
      throw new Error(`El borrador ${item.draftId} no coincide con el seguro esperado`)
    }
    if (draft.deletedAt) {
      console.log(`[SKIP] ${draft.description} (${item.draftId}): ya eliminado`)
      continue
    }
    if (draft.status !== 'pending') {
      throw new Error(`El borrador ${item.draftId} no está pendiente`)
    }
    console.log(
      `[SOFT-DELETE] ${draft.description} ${draft.amountMinor} · borrador ${item.draftId} (${draft.date?.toDate?.().toISOString().slice(0, 10)}) — real: ${confirmed.id}`,
    )
    ops.push({
      type: 'update',
      ref: txCol.doc(item.draftId),
      data: { deletedAt: now, deletedBy: OWNER_UID, updatedAt: now, updatedBy: OWNER_UID },
    })
    ops.push({
      type: 'set',
      ref: txCol.doc(item.draftId).collection('audit').doc(),
      data: {
        action: 'deleted',
        by: OWNER_UID,
        byName: OWNER_NAME.slice(0, 120),
        at: now,
        summary: item.reason.slice(0, 500),
        changes: null,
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
  for (const op of ops) {
    if (op.type === 'set') batch.set(op.ref, op.data)
    else batch.update(op.ref, op.data)
  }
  await batch.commit()
  console.log('Aplicado OK.')
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
