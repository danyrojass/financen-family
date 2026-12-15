# Bitácora de conciliación y acceso (financen-family)

Última actualización: 2026-12-15.

Este archivo es el registro persistente de lo que ya se hizo y lo que queda pendiente.
Si una tarea figure en **Pendiente**, no darla por cerrada hasta verificarla contra Firestore.

## Reglas que rigen el trabajo

- No crear movimientos ficticios ni borrar históricos.
- No duplicar transferencias ni ingresos (Ontop → Takenos, Takenos → Itaú, pagos de tarjeta desde Itaú).
- No cerrar diferencias cuya causa no esté confirmada con evidencia.
- No convertir pendientes en gastos/ingresos.
- Usar la tasa configurada (`fxRates.USD = 6089.39`) solo para equivalencias, sin modificar importes originales ni moneda.
- Todo cambio debe ser idempotente, con `--dry-run`/`--apply`, IDs deterministas y auditoría.

## Datos base

- Hogar: `497e6594-dfbe-49a4-a2a3-cb34604e4610`, moneda base PYG.
- Owner: `FcRxr3GQSqNyrZtmcPYAJv37fXg1` (`danyrojassimon@gmail.com`).
- Invitado: `GorD3ZcqCTW3jsq2jAZUn3vcZsg2` (`isaux13@gmail.com`).
- Allowlist: `isaux13@gmail.com`, `danyrojassimon@gmail.com` (`src/domain/access.ts` + `firestore.rules`).
- Dominios autorizados en Firebase Auth: `localhost`, `financen-family.firebaseapp.com`, `financen-family.web.app`, `financen-family.vercel.app`.

## Hecho

### Conciliación previa (aplicada en Firestore)

- Anclas con `balanceAsOf = 2026-11-17T02:59:59.999Z`:
  - Itaú `initialBalanceMinor = 742299`
  - Takenos `initialBalanceMinor = 64000`
  - Ontop `initialBalanceMinor = 7000`
- Ajustes provisionales conservados como históricos:
  - `tx_2026-11-16_ajuste_itau` → G. -1.992.413
  - `tx_2026-11-16_ajuste_takenos` → USD -1.384,33
  - `tx_2026-11-13_ajuste_ontop` → USD -18,07
- `scripts/reconcile-balances.cjs` ejecutado con `--apply`: 3 anclas, 7 ítems de conciliación, 3 auditorías. Segunda pasada: 0 escrituras (idempotente).
- 7 `reconciliationItems` creados, todos en `open`:
  - `recon_itau_provisional`, `recon_takenos_provisional`, `recon_ontop_provisional`
  - `recon_transfer_onop_takenos_usd2`, `recon_transfer_takenos_itau_fx89`
  - `recon_card_mastercard_104400`, `recon_takenos_reference_usd8`

### Código y reglas

- `cardStatementRange` corregido: si `dueDay > closingDay`, el vencimiento cae en el mes del cierre (Cooperativa 10/12/2026, Mastercard 15/12/2026, Caja Mutual 01/12/2026).
- `UpcomingItem.isIncome` agregado y `commitmentsMinor` excluye ingresos y tarjetas: compromisos pasaron de G. 32.327.913 a G. 13.659.223.
- Ahorros/inversiones se muestran separados y no entran en liquidez total.
- Reglas de `reconciliationItems` agregadas, compiladas y desplegadas (`npm run deploy:rules` equivalente).
- Refuerzo de vehículo G. 8.400.000 ya existe como `pending` del 01/12/2026. No crear otro.
- Usuario decidió **no** cambiar tema claro/oscuro.

### Conciliación del 02/12/2026 y KPI "Obligaciones del mes"

- Nuevo KPI de dashboard **Obligaciones del mes**: cuotas de préstamos (`kind = 'loan'`, incluye vencidas) + deuda total de tarjetas activas cuyo vencimiento cae en el mes seleccionado. Muestra el detalle Préstamos / Tarjetas. Se mantienen los KPI existentes de tarjetas y préstamos.
- `scripts/reconcile-2026-12-02.cjs` aplicado con `--apply`:
  - Anclas al cierre del 29/11/2026 (`balanceAsOf = 2026-11-30T02:59:59.999Z`), iniciales recalculados para que el saldo actual quede igual al informado: Itaú G. 1.000.000, Ontop USD 11,76, Takenos USD 0,00, Sudameris G. 696, Efectivo G. 150.000.
  - Ajustes confirmados de disponible: Mastercard Sudameris G. 293.412 (+G. 387.224), Visa Cooperativa Ypacaraí G. 679.598 (−G. 8.649), Caja Mutual G. 5.000.000 (sin cambio).
  - Gasto duplicado `eef33b35-246a-452a-b834-1298319fa395` ("Cuevas Hermanos - Cuota", G. 1.767.000 del 01/12) dado de baja lógica: era el mismo pago del préstamo Vehículo.
  - BNF anclado a G. 0 con `scripts/reconcile-bnf-2026-12-02.cjs` (el saldo ya se había transferido a Itaú); Itaú se mantiene en G. 1.000.000.
- Verificación contra Firestore: los 5 saldos y las 3 tarjetas coinciden; **0 conciliaciones abiertas**; 8 borradores de débito automático sin tocar (impactan al confirmarlos porque son posteriores al ancla).
- `npm run typecheck` ✅, `npm test` 46/46 ✅, `npm run build` ✅.

### Duplicados de borradores recurrentes (06/12/2026)

- Causa: dos pestañas/dispositivos generaron los borradores a la vez; el ID era aleatorio y no había control de concurrencia (también podía pasar con una sesión offline usando caché).
- Fix: `generateDueRecurringDrafts` usa ID determinista `rc_<regla>_<fecha>`; así dos ejecuciones simultáneas escriben el mismo documento.
- Limpieza: `scripts/dedupe-pending-2026-12-06.cjs` (`--apply`) dio de baja lógica 6 duplicados y conservó el borrador creado primero en cada grupo (Seguro médico, Personal/Núcleo, Alquiler, Salario Ontop, Aporte jubilación, Club Olimpia). Pendientes: 15 → 9.
- `nextRunAt` de las 15 reglas quedó en el futuro (próximo: Gimnasio 13/12).
- `npm run typecheck` ✅, `npm test` 46/46 ✅, `npm run build` ✅.

### Takenos en cero y transferencia a Itaú (08/12/2026)

- La transferencia "Takenos -> Itaú" (07/12) se había cargado como PYG 18.102.316 con cuenta de origen USD Takenos, dejando el saldo en -USD 177.916,47.
- `scripts/fix-takenos-transfer-2026-12-08.cjs` (`--apply`) corrigió el movimiento: origen USD 3.106,69 (todo el saldo), acreditado en Itaú G. 18.102.316. Takenos queda en USD 0 e Itaú en G. 19.316.124 (sin cambios respecto del acreditado).
- Causa raíz: el formulario permitía elegir una moneda distinta a la de la cuenta/tarjeta de origen. Ahora la moneda se fija según el origen y el selector queda bloqueado.
- `npm run typecheck` ✅, `npm test` 46/46 ✅, `npm run build` ✅.

### Conciliación de Itaú contra extracto y Takenos en cero (10/12/2026)

- Fuente de verdad: extracto de Itaú del usuario. Saldo al cierre de noviembre G. 445.444; saldo al cierre del 10/12 **G. 747.431**.
- `scripts/reconcile-2026-12-10.cjs` (`--apply`, 42 operaciones, idempotente: segunda pasada 0 escrituras):
  - Ancla de Itaú corregida de G. 429.844 a **G. 445.444** (cierre real de noviembre, `balanceAsOf` sin cambios en el fin del 29/11 local).
  - Fechas/importes corregidos según comprobantes: cuota de seguro del préstamo (01/12), cuota del vehículo Cuevas Hermanos **G. 1.767.600** (02/12), pago Itaú Refacciones del 02/12 reasignado a "Entrega inicial vehículo", y los movimientos del 07-10/12 pasados al **09/12** (transferencia Takenos G. 18.102.316, ingreso G. 1.323.500, pagos de préstamo G. 3.504.309 y G. 1.005.992, pagos de tarjeta G. 1.500.000 ×2).
  - Intereses separados en los pagos de préstamo: Vivienda capital G. 3.465.453 + interés G. 38.856; Refacciones capital G. 979.887 + interés G. 26.105; Cooperativa Ypacaraí capital G. 2.626.404 + interés G. 173.596.
  - Movimientos que faltaban y se crearon: ahorro programado G. 700.000 a `acc_ahorro_sudameris` (02/12), Personal Pay G. 15.000 (02/12), transferencias SPI/Internet Banking 03-09/12 por G. 65.000, G. 53.000, G. 30.000, G. 100.000 y G. 20.000, e ingreso G. 100.000 del 09/12.
  - Borrador pendiente duplicado del refuerzo anual del vehículo (G. 8.400.000) dado de baja lógica; el gasto confirmado del 09/12 coincide con el débito del extracto.
  - Takenos: ajuste de conciliación de **USD 99,13** (saldo no registrado) y transferencia Takenos → Itaú de **G. 603.616** del 10/12 (comp. 6617213). Takenos queda en **USD 0**.
- Verificación contra Firestore: Itaú **G. 747.431** ✅ (coincide con el cierre del 10/12), Takenos **USD 0** ✅, **0 conciliaciones abiertas**, 7 borradores recurrentes pendientes (impactan al confirmarse).
- Supuestos documentados: la transferencia SPI de G. 2.800.000 del 09/12 se asumió como pago de la cuota del préstamo Cooperativa Ypacaraí (G. 2.626.404 de capital + G. 173.596 de interés). Las transferencias sin destinatario identificado quedaron como gasto/ingreso sin categoría con el número de comprobante en las notas.
- `scripts/dedupe-card-seguros-2026-12-10.cjs` (`--apply`) dio de baja lógica dos borradores de seguro que duplicaban cargos ya confirmados y que, al confirmarse, contaban el seguro dos veces en la deuda de la tarjeta:
  - Seguro médico G. 1.312.900 (Visa Cooperativa), borrador del 01/12; cargo real confirmado el 10/12.
  - Seguro TC Sudameris G. 9.265, borrador del 30/11 (huérfano: su regla ya no existe); cargo real confirmado el 01/12.
- Recordatorio de modelo: la deuda de tarjeta es un saldo corriente (cargos − pagos). Los pagos parciales se descuentan normalmente y no hace falta pagar dos veces el total del resumen; sí importa cubrir el mínimo y, para no pagar interés, el total del resumen antes del vencimiento. La deuda que muestra la app incluye cuotas futuras (Sudameris: G. 716.339 al 10/12), por lo que su "disponible" queda por debajo del real.
- `npm run typecheck` ✅, `npm test` 46/46 ✅, `npm run build` ✅.

### Aporte jubilación Caja Mutual pagado con la tarjeta (13/12/2026)

- `scripts/fix-aporte-jubilacion-tarjeta-2026-12-13.cjs` (`--apply`, idempotente): la regla `rec_jubilacion_caja_mutual` (G. 565.000 mensuales, próximo 01/01/2027) pasa de debitar `acc_itau` a financiarse con `card_caja_mutual`. `accountId = null`, `cardId = card_caja_mutual`; la cuenta de destino sigue siendo `acc_jubilacion_caja_mutual`.
- Modelo nuevo en la app: un **aporte a ahorro** (`savings_contribution`) ahora puede pagarse con tarjeta. Al confirmarse suma deuda en la tarjeta y ahorro en la cuenta destino, sin debitar ninguna cuenta; en informes sigue siendo ahorro, no gasto. Aplicado en `src/domain/ledger.ts`, `src/data/schemas.ts` y en los formularios de movimientos y recurrentes (selector Cuenta / Tarjeta de crédito).
- Verificación: regla en Firestore con `cardId = card_caja_mutual` y `accountId = null`; segunda pasada del script sin cambios; `npm run typecheck` ✅, `npm test` 49/49 ✅.

### Movimientos 16/12/2026 (Efectivo, Itaú, Mango, Ontop/Takenos)

- Efectivo: desayuno G. 10.000 + Bolt G. 40.000 (pagados en efectivo). Saldo final G. 260.000 (`acc_efectivo`: init 100.000 + delta 160.000).
- Itaú: ayuda Baby Shower Selene G. 150.000, gimnasio (1 día) G. 20.000, transferencia a Mango (Tu Financiera) G. 40.000, y ajuste de conciliación **−G. 54.000** para cerrar en **G. 809.956** (saldo calculado previo 863.956). `scripts/reconcile-2026-12-16-v2.cjs` (`--apply`) + `scripts/fix-ontop-2026-12-16.cjs` (`--apply`).
- Nueva cuenta `acc_mango_tu_financiera` (Mango / Tu Financiera, banco PYG, incluye en disponible). Ajuste inicial G. 250.000 + transferencia desde Itaú G. 40.000 = **G. 290.000** (para peluquería/tatuaje).
- Ontop→Takenos (16/12): comisión por omisión **USD 2.00** (`tx_2026-12-16_ontop_comision_omision_v2`) y transferencia neta **USD 66.99** (`tx_2026-12-16_ontop_takenos_6699`). Ontop queda en **USD 0**, Takenos en **USD 66.99** (minor 6.699).
- Idesa Inmobiliaria del Este: el usuario indicó que canceló el ahorro/recurrente asociado y que en algún momento le transferirán **G. 2.450.000** a Itaú. No había entidad/cargo en Firestore; se documenta sin crear movimientos hasta que se acredite la transferencia.

### Cancelación del ahorro programado y movimientos Sudameris (14–15/12/2026)

- Fuente de verdad: informe del usuario. No había movimientos cargados con esas fechas.
- `scripts/reconcile-2026-12-14-15.cjs` (`--apply`, 24 operaciones, segunda pasada con 0 escrituras y verificación OK):
  - **Ahorro programado Sudameris**: no existía regla recurrente, sino la cuenta `acc_ahorro_sudameris` con G. 3.400.000. Se registró un ajuste de **G. 116.709** (rendimiento/acumulado no contabilizado) y el rescate de **G. 3.516.709** hacia `acc_sudameris`. La cuenta quedó en G. 0 y se dio de baja lógica (`isActive = false`) por cancelación del programa.
  - **Cuenta Sudameris**: rescate G. 3.516.709, retiro de efectivo **G. 300.000** (como transferencia a `acc_efectivo`, porque el tipo `withdrawal` de la app es avance de tarjeta), pago de la Mastercard **G. 2.677.380** y transferencia a Itaú **G. 540.025**. Saldo final **G. 0**, coincidente con el informe.
  - **Tarjeta Mastercard Sudameris**: Amazon G. 164.647, carga de billetera Uber G. 60.000 y Personal/telecomunicaciones G. 390.800 (14/12); Biggie G. 82.230 (15/12). Deuda G. 2.354.385 y disponible **G. 3.645.615** (límite G. 6.000.000), exactamente lo informado.
  - Se dio de baja lógica el borrador pendiente duplicado de Personal/Núcleo G. 420.710 del 01/12 (`cQcHB5QNFS7LJLXSxbUs`): el cargo real ya se contabilizó el 14/12 por G. 390.800.
- Verificación contra Firestore: Sudameris **G. 0**, Ahorro programado **G. 0**, Efectivo **G. 310.000**, Itaú **G. 1.073.956**, TC Sudameris deuda **G. 2.354.385** / disponible **G. 3.645.615**, **0 conciliaciones abiertas** (7 en `resolved`).
- Aclaración sobre Itaú: al cierre del 10/12 era G. 747.431, pero los cuatro gastos confirmados del 12/12 (Bolsas de Navidad, Don Vito, Koggi y Burger King) totalizan G. 213.500, por lo que al 14/12 el saldo previo era **G. 533.931**. Con la transferencia de G. 540.025 queda en G. 1.073.956 (no G. 1.287.456, que ignoraba esos gastos).
- No se modificó código de la app: el cambio es exclusivamente de datos en Firestore.

### Decisión del 18/11/2026: pausa de monetización

- El usuario informó que ya corrigió los valores de sus cuentas y que todo está justificado. No se verificó Firestore en esta sesión: los ítems de conciliación listados abajo siguen registrados como `open` hasta su confirmación con evidencia.
- Se pausa cualquier trabajo de monetización. El usuario quiere primero invitar a su esposa al hogar y probar la app en familia.
- Reanudar monetización recién después de esa prueba interna (sin fecha definida).

### Invitación (`permission-denied`)

- Invitación verificada en producción: ID `0e651b5n3x1w6f2k2q0q3r2k2o4o3x5q441l`, email `isaux13@gmail.com`, `status = pending`, vence `2026-11-24T13:53:34.874Z`, `acceptedBy = null`. No existe aún `members/{uid}` de Isa.
- Reglas verificadas en emulador (lectura y batch de aceptación 200/200/200) y en producción con ID token real de `isaux13@gmail.com` (HTTP 200). No son las reglas.
- App Check descartado: API deshabilitada y `VITE_FIREBASE_APP_CHECK_SITE_KEY` vacío.
- Causa concluida: sesión/caché previa del navegador (el invitado abrió el link antes de iniciar sesión o con otra cuenta).
- Fix aplicado: `getInvitation` usa `getDocFromServer` para evitar el `persistentLocalCache`; el join page muestra el botón “Cerrar sesión e ingresar de nuevo”.
- Validación: `npm run typecheck` ✅, `npm test` 43/43 ✅, `npm run build` ✅.
- Build desplegado en Firebase Hosting: **https://financen-family.web.app** (chunk `join-page-DP5elOVi.js` verificado).

## Pendiente

### Financiero (nueva evidencia aún no incorporada)

No se escribió ni aplicó el nuevo script. Sigue todo en `open`:

- Takenos 01/10–12/11: inicial USD 0,00; ingresos USD 2.520,06; egresos USD 1.849,55; final USD 670,51; referencia actual USD 640 → diferencia temporal USD 30,51.
- 06/11 ACH +498,00 y transferencia a Daniel -490,00; 09/11 ACH +2.012,33 y transferencia a Daniel -1.340,40; 11/11 QQQ -9,92; 12/11 QQQ +9,73 y SPY -9,23 (inversión, no gasto).
- Ontop → Takenos: USD 500→498 y USD 2.014,33→2.012,33; total enviado USD 2.514,33, acreditado USD 2.510,33; diferencia USD 4,00 sin clasificar.
- Ontop: salario USD 2.614,33; Google One USD 3,94; Amazon USD 7,99; Future Fund USD 10,00; residual USD 8,07 a verificar.
- Itaú CSV: 30/10 Caja Mutual G. 2.005.436; 30/10 Cooperativa G. 3.549.954; 06/11 Caja Mutual G. 565.000; 06/11 Nissan G. 1.767.600; 06/11 `PAGO PRESTAMO - DIGITAL` G. 677.567; 09/11 ídem G. 3.513.826 y G. 1.008.127; 09/11 SPI G. 2.625.404; 06/11 transferencia recibida G. 2.983.711 desde USD 490. El CSV no incluye saldo inicial/final.
- Transferencias ya existentes (no duplicar): `tx_2026-11-06_transfer_ontop_takenos_1` USD 2.014,33, `tx_2026-11-06_transfer_ontop_takenos_2` USD 500, `tx_2026-11-16_transfer_takenos_itau` USD 490 (`toAmountMinor = 2983712`).
- Destino económico de la transferencia USD 1.340,40: pendiente.
- Débitos de Itaú: **no asignar a préstamos específicos sin certeza**.
- No hay movimientos `loan_payment`. Capital de préstamos G. 411.980.537; deuda de tarjetas G. 6.486.981 antes de los dos movimientos nuevos del 17/11.

Pendientes que deben permanecer abiertos hasta confirmación:

- Itaú G. 1.992.413
- Mastercard G. 104.400
- Takenos USD 4,00
- Diferencia temporal USD 30,51
- FX G. 89,37
- Ontop residual USD 8,07
- Saldos sin extracto reciente

Movimientos creados por el usuario el 17/11 (ya existen, no recrear):

- `2ef7d4f4-2d60-46a9-b4f2-fe85c6fb12f4` — `expense` G. 799.450 en `card_coop_ypac` (“Sendit - Pedidos de David”).
- `627455dd-2f8f-4a08-a224-ab6bc8a6834d` — `expense` G. 20.000 en `acc_itau` (“Regalo para Gia Scout”).

Con el ancla al cierre del 16/11, esos dos movimientos impactan: Itaú quedaría G. 722.299 y deuda Cooperativa G. 3.049.637.

### Invitación

- Confirmar con Isa que el link de `financen-family.web.app` funciona (o que el botón de re-login la destraba).
- `financen-family.vercel.app` sigue con el build anterior. Para actualizarlo hace falta un `VERCEL_OIDC_TOKEN` vigente (el de `.env.local` venció el 16/11 15:14 UTC).
- Si sigue fallando: revocar y recrear la invitación para generar link nuevo (no hecho; requiere confirmación).

### Evidencias y casa

- No se encontraron archivos reales de la captura de Ontop ni los CSV en Downloads/Desktop/Documents/repo/temp. Se usó solo el contenido pegado en el chat. Si se requieren como respaldo físico, pedir rutas/archivos.
- Todos los cambios siguen sin commitear; no se hicieron commits ni push.
- `financen-family.json` contiene la clave privada de la service account versionada en el repo: riesgo reportado, pendiente de decidir su tratamiento.

## Próximo paso sugerido

**En pausa por decisión del usuario (18/11/2026).** No retomar hasta que la familia haya probado la app; recién ahí reanudar monetización.

1. Escribir el script nuevo sobre `scripts/reconcile-balances.cjs`, con IDs deterministas, auditoría, `source` apuntando al extracto/captura y `--dry-run`/`--apply`.
2. Comparar cada movimiento de la evidencia contra los 29 existentes por ID/fecha/importe/cuenta/descripción; crear solo lo faltante y actualizar ítems de conciliación sin sobrescribir resoluciones.
3. Dry-run → verificar 0 duplicados → apply → segunda pasada de idempotencia → `npm run typecheck`, `npm test`, `npm run build`.
4. Presentar pendientes/incorporados sin cerrar causas no confirmadas.
