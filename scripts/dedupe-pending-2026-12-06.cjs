/**
 * Limpieza de borradores recurrentes duplicados (2026-12-06).
 *
 * Causa: dos pestañas/dispositivos generaron los borradores a la vez
 * (el ID era aleatorio y no habia control de concurrencia).
 *
 * Este script agrupa los pendientes por tipo + importe + moneda + fecha +
 * regla recurrente y da de baja logica a todos menos el creado primero.
 *
 * Uso:
 *   node scripts/dedupe-pending-2026-12-06.cjs            -> dry-run
 *   node scripts/dedupe-pending-2026-12-06.cjs --apply    -> aplica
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

async function main() {
  const apply = process.argv.includes('--apply')
  console.log(`Modo: ${apply ? 'APLICAR' : 'DRY-RUN'}`)

  if (!getApps().length) {
    initializeApp({ credential: cert(JSON.parse(fs.readFileSync(SERVICE_ACCOUNT, 'utf8'))) })
  }
  const db = getFirestore()
  const h = db.collection('households').doc(HID)
  const txSnap = await h.collection('transactions').get()
  const txs = txSnap.docs.map((d) => ({ id: d.id, ...d.data() }))

  const pending = txs.filter((t) => t.status === 'pending' && !t.deletedAt)
  const groups = new Map()
  for (const t of pending) {
    const key = [
      t.type,
      t.amountMinor,
      t.currency,
      t.date?.toDate?.().toISOString() ?? '',
      t.recurringId ?? '',
      t.cardId ?? '',
      t.accountId ?? '',
      t.toAccountId ?? '',
    ].join('|')
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(t)
  }

  const now = Timestamp.now()
  const ops = []
  for (const [key, list] of groups) {
    if (list.length < 2) continue
    const ordered = [...list].sort((a, b) => {
      const aAt = a.createdAt?.toDate?.().getTime() ?? 0
      const bAt = b.createdAt?.toDate?.().getTime() ?? 0
      if (aAt !== bAt) return aAt - bAt
      return a.id.localeCompare(b.id)
    })
    const [keep, ...extras] = ordered
    console.log(`\n${keep.description} | ${keep.type} ${keep.amountMinor} ${keep.currency}`)
    console.log(`  [KEEP]   ${keep.id} creado ${keep.createdAt?.toDate?.().toISOString() ?? '?'}`)
    for (const extra of extras) {
      console.log(`  [DELETE] ${extra.id} creado ${extra.createdAt?.toDate?.().toISOString() ?? '?'}`)
      ops.push({
        type: 'update',
        ref: h.collection('transactions').doc(extra.id),
        data: {
          deletedAt: now,
          deletedBy: OWNER_UID,
          updatedAt: now,
          updatedBy: OWNER_UID,
        },
      })
      ops.push({
        type: 'set',
        ref: h.collection('transactions').doc(extra.id).collection('audit').doc(),
        data: {
          action: 'deleted',
          by: OWNER_UID,
          byName: OWNER_NAME.slice(0, 120),
          at: now,
          summary: `Borrador recurrente duplicado: ${extra.id} (se conserva ${keep.id})`.slice(0, 500),
          changes: null,
        },
      })
    }
  }

  console.log(`\nGrupos con duplicados: ${[...groups.values()].filter((l) => l.length > 1).length}`)
  console.log(`Total operaciones: ${ops.length} (${ops.length / 2} bajas + auditorias)`)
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
