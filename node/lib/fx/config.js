'use strict';

// Reglas de la "Conciliación FX": órdenes de compra / venta de dólares de BankService
// (fx-orders-settlement-*.csv) contra los movimientos de IBS 25001 a 25012 y los
// débitos pendientes. Importes en centavos.
//
// Cada orden COMPLETED genera 6 movimientos con su receiptNumber como comprobante.
// Compra y venta se nombran desde el banco (BankService informa el side desde el
// cliente: un BUY del cliente es una venta del banco):
//   Venta de USD del banco (BUY, el cliente paga pesos):    25001 a 25006
//   Compra de USD del banco (SELL, el cliente paga dólares): 25007 a 25012
// Los débitos al cliente que no se pueden hacer quedan en débitos pendientes.
module.exports = {
  movimientos: ['25001', '25002', '25003', '25004', '25005', '25006', '25007', '25008', '25009', '25010', '25011', '25012', '25034', '25035'],
  // Débitos (25034) y créditos (25035) de operaciones de FX (cambio de moneda). Cada
  // orden COMPLETED se busca primero en sus movimientos de compra (25001-25006) o venta
  // (25007-25012); si no tiene ninguno, se concilia acá, según su side: un débito
  // 25034 y un crédito 25035 en las Cajas de Ahorro del cliente, el débito en la
  // moneda que entrega y el crédito en la que recibe,
  // cada uno por el importe de la orden. La orden se busca por comprobante
  // (receiptNumber) y, si no está, por el número de ticket (ticketNumber).
  extras: [
    // Compra y venta vistas desde el banco: BankService las informa desde el cliente,
    // así que una venta (SELL) del cliente es una compra del banco y al revés.
    // Compra del banco (SELL del cliente): el cliente entrega USD y recibe pesos.
    { lado: 'EXTRA_COMPRA', side: 'SELL', clave: 'compraExtra', titulo: 'IBS - FX Compra (25034 - 25035)', monedaDebito: 'USD', monedaCredito: 'ARS' },
    // Venta del banco (BUY del cliente): el cliente entrega pesos y recibe USD.
    { lado: 'EXTRA_VENTA', side: 'BUY', clave: 'ventaExtra', titulo: 'IBS - FX Venta (25034 - 25035)', monedaDebito: 'ARS', monedaCredito: 'USD' },
  ],
  movsExtra: { debito: { cod: '25034', tipo: 'D', nombre: 'Débito' }, credito: { cod: '25035', tipo: 'C', nombre: 'Crédito' } },

  // tipo de cada movimiento: 'C' crédito, 'D' débito (25001 a 25006 según los movimientos
  // que genera el proceso; 25007 a 25012 igual: impares créditos, pares débitos).
  lados: [
    {
      lado: 'BUY',
      clave: 'compra',
      titulo: 'IBS - FX Venta de USD (25001 - 25006)',
      movs: [
        { cod: '25001', tipo: 'C', moneda: 'ARS', titular: 'cocos', contraparte: 'cliente', nombre: 'Cuenta Corriente 11000524 · pesos', cuentaFija: '11000524' },
        { cod: '25002', tipo: 'D', moneda: 'ARS', titular: 'cliente', contraparte: 'cocos', nombre: 'Caja de Ahorro del cliente · pesos' },
        { cod: '25003', tipo: 'C', moneda: 'ARS', titular: 'cliente', contraparte: 'cliente', nombre: 'Caja de Ahorro del cliente · pesos' },
        { cod: '25004', tipo: 'D', moneda: 'USD', titular: 'cliente', contraparte: 'cliente', nombre: 'Caja de Ahorro del cliente · USD' },
        { cod: '25005', tipo: 'C', moneda: 'USD', titular: 'cliente', contraparte: 'cocos', nombre: 'Caja de Ahorro del cliente · USD' },
        { cod: '25006', tipo: 'D', moneda: 'USD', titular: 'cocos', contraparte: 'cliente', nombre: 'Cuenta Corriente 11000525 · USD', cuentaFija: '11000525' },
      ],
    },
    {
      lado: 'SELL',
      clave: 'venta',
      titulo: 'IBS - FX Compra de USD (25007 - 25012)',
      movs: [
        { cod: '25007', tipo: 'C', moneda: 'USD', titular: 'cocos', nombre: 'Cuenta Corriente 11000525 · USD', cuentaFija: '11000525' },
        { cod: '25008', tipo: 'D', moneda: 'USD', titular: 'cliente', nombre: 'Caja de Ahorro del cliente · USD' },
        { cod: '25009', tipo: 'C', moneda: 'USD', titular: 'cliente', nombre: 'Caja de Ahorro del cliente · USD' },
        { cod: '25010', tipo: 'D', moneda: 'ARS', titular: 'cliente', nombre: 'Caja de Ahorro del cliente · pesos' },
        { cod: '25011', tipo: 'C', moneda: 'ARS', titular: 'cliente', nombre: 'Caja de Ahorro del cliente · pesos' },
        { cod: '25012', tipo: 'D', moneda: 'ARS', titular: 'cocos', nombre: 'Cuenta Corriente 11000524 · pesos', cuentaFija: '11000524' },
      ],
    },
  ],
  // Según IBS: 25001/25012 van en la Cuenta Corriente 11000524 (pesos) y 25006/25007
  // en la 11000525 (dólares), siempre las mismas (cuentaFija); 25002 a 25005 y 25008 a
  // 25011 van en las Cajas de Ahorro del cliente, en pesos y en dólares (el crédito y
  // el débito de cada moneda en la misma cuenta).
  // Titular de la cuenta de cada movimiento: el cliente de la orden (en las
  // excepciones va su nombre, customerFullName) o Cocos Capital S.A. (las Cuentas
  // Corrientes fijas).
  titulares: { cliente: 'Cliente', cocos: 'Cocos Capital S.A.' },
  // CUIT de los titulares fijos (el del cliente viene en cada orden de BankService).
  cuitTitulares: { cocos: '30708424478' },
  // Contraparte de cada movimiento (campo "contraparte" de los movs, según los
  // movimientos que genera el proceso: 25001 a 25006): el cliente de la orden o Cocos.
  // Se informa en las excepciones (Descripcion_Contraparte / CUIT_Contraparte) y el
  // ajuste la usa en los renglones.
  contrapartes: { cocos: { nombre: 'COCOS CAPITAL S.A', cuit: '30708424478' } },
  monedas: { ARS: '0', USD: '2' },
  // Usuarios de proceso (cualquier otro = carga manual): 123123123 los del mismo día;
  // 36077255 y 55555555 los del cierre.
  usuariosProceso: ['123123123', '36077255', '55555555'],
  estadosFinales: ['COMPLETED', 'FAILED'],
  // Órdenes que no se tienen en cuenta en la conciliación (ni en los indicadores ni
  // en excepciones), salvo que IBS tenga movimientos de su comprobante.
  estadosIgnorados: ['ABANDONED'],
};
