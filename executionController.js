/**
 * ExecutionController — Biblioteca genérica de control de tiempo para Google Apps Script.
 * 
 * Objetivo: ofrecer un patrón reutilizable para tareas prolongadas que deban
 * respetar el límite de ~6 min por ejecución, con control de concurrencia,
 * estimación de tiempo restante basada en estadísticas históricas y limpieza segura.
 * 
 * Uso típico:
 *   const ctx = ExecutionControl.start({ namespace: "FILES" });
 *   if (!ctx) return; // Otra ejecución activa o no se pudo tomar el lock
 *   try {
 *     ExecutionControl.runLoop(ctx, items, ({ item, ...args }) => {
 *       // ... procesar item ...
 *     }, extraArgs)
 *   } finally {
 *     ExecutionControl.finish(ctx); // guarda estado y libera lock
 *   }
 */
var ExecutionController = (function () {
  'use strict';

  /** @typedef {Object} TimeStats
   *  @property {number} maxTime     Máximo histórico (ms) por ítem
   *  @property {number} movingAvg   Promedio móvil (ms) por ítem
   *  @property {number[]} lastItems Lista de últimos tiempos (ms)
   */

  /** @typedef {Object} Ctx
   *  @property {string} namespace
   *  @property {GoogleAppsScript.Properties.Properties} props
   *  @property {GoogleAppsScript.Lock.Lock} lock
   *  @property {Date} startTime
   *  @property {string} executionId
   *  @property {TimeStats} stats
   *  @property {number} processedCount
   *  @property {Required<Config>} config
   */

  /** @typedef {Object} Config
   *  @property {string}   [namespace="DEFAULT"]         Prefijo para propiedades y estado
   *  @property {number}   [maxRunTimeMs=348000]         Tiempo máximo de ejecución que usará la lib (5.8 min)
   *  @property {number}   [safetyMargin=0.25]           Margen adicional sobre la estimación
   *  @property {number}   [absoluteMinTimeMs=30000]     Estimación mínima por ítem en falta de histórico
   *  @property {number}   [repairThresholdMs=900000]    Umbral para reparar estados huérfanos (15 min)
   *  @property {number}   [sleepMs=2000]                Pausa para reintentos/limpieza
   *  @property {number}   [lockWaitMs=500]              Tiempo a esperar al intentar tomar el lock (tryLock)
   *  @property {"script"|"user"|"document"} [lockScope="script"] Alcance del LockService
   *  @property {"script"|"user"|"document"} [propertiesScope="script"] Alcance del PropertiesService
   *  @property {number}   [statsWindow=10]              Tamaño de la ventana de últimos ítems
   *  @property {number}   [bufferMultiplier=1.5]        Buffer extra exigido sobre la estimación
   *  @property {"max"|"avg"|"hybrid"} [estimator="max"] Estrategia de estimación por ítem
   *  @property {boolean}  [persistStats=true]           Si guarda estadísticas al finalizar
   *  @property {number}   [cleanupMaxAttempts=3]        Número máximo de reintentos de la limpieza del estado
   *  @property {number}   [cleanupOverheadMs=200]       Tiempo de extra por cada reintento de la limpieza del estado
   *  @property {string}   [startMsg]                    Mensaje personalizado de inicio
   *  @property {string}   [finishMsg]                   Mensaje personalizado de terminación
   */

  // -------------------- Valores por defecto --------------------
  var DEFAULTS = {
    namespace: 'DEFAULT',
    maxRunTimeMs: Math.round(5.8 * 60000),
    safetyMargin: 0.25,
    absoluteMinTimeMs: 30000,
    repairThresholdMs: 15 * 60000,
    sleepMs: 2000,
    lockWaitMs: 500,
    lockScope: 'script',
    propertiesScope: 'script',
    statsWindow: 10,
    bufferMultiplier: 1.5,
    estimator: 'max',
    persistStats: true,
    cleanupMaxAttempts: 3,
    cleanupOverheadMs: 200,
    startMsg: "Comienza el control de la ejecución",
    finishMsg: "Termina el control de la ejecución",
  };

  // -------------------- Utilidades internas --------------------
  /** Devuelve la fecha actual (ms) */
  function nowMs() { return Date.now(); }

  /** Combina configs con defaults */
  function resolveConfig(config) {
    var resolved = {};
    for (var k in DEFAULTS) resolved[k] = DEFAULTS[k];
    if (config) for (var p in config) resolved[p] = config[p];
    return /** @type {Required<Config>} */ (resolved);
  }

  /** Obtiene Properties según alcance elegido */
  function getProps(scope) {
    if (scope === 'user') return PropertiesService.getUserProperties();
    if (scope === 'document') return PropertiesService.getDocumentProperties();
    return PropertiesService.getScriptProperties();
  }

  /** Obtiene Lock según alcance elegido */
  function getLock(scope) {
    if (scope === 'user') return LockService.getUserLock();
    if (scope === 'document') return LockService.getDocumentLock();
    return LockService.getScriptLock();
  }

  /** Claves con namespace */
  function K(ns, key) { return key + '_' + ns; }

  /** Lee JSON seguro de props */
  function readJson(props, key) {
    try {
      var raw = props.getProperty(key);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  /** Escribe JSON en props */
  function writeJson(props, key, obj) {
    props.setProperty(key, JSON.stringify(obj));
  }

  /** Estimador configurable del tiempo por paso (ms) */
  function estimateNext(stats, cfg, processedCount) {
    var base;
    if (cfg.estimator === 'avg') {
      base = stats.movingAvg || stats.lastItems?.[0] || cfg.absoluteMinTimeMs;
    } else if (cfg.estimator === 'hybrid') {
      var avg = stats.movingAvg || stats.lastItems?.[0] || cfg.absoluteMinTimeMs;
      var max = stats.maxTime || avg;
      base = Math.max(avg, max);
    } else { // 'max'
      base = stats.maxTime || stats.lastItems?.[0] || cfg.absoluteMinTimeMs;
    }
    // margen + pequeña protección para primeras N iteraciones
    var hasRealData = processedCount > 0 && stats.lastItems && stats.lastItems.length > 0;
    var bootstrapFactor = !hasRealData || processedCount < 2 ? 1.2 : 1.0;
    return base * (1 + cfg.safetyMargin) * bootstrapFactor;
  }

  /** Calcula el tiempo extra necesario para limpieza segura (ms) */
  function computeCleanupBudgetMs(cfg) {
    var attempts = Math.max(1, cfg.cleanupMaxAttempts || 1);
    var sleeps = Math.max(0, attempts - 1) * (cfg.sleepMs || 0);
    var overhead = cfg.cleanupOverheadMs || 0;
    return sleeps + overhead;
  }

  // -------------------- Funciones internas --------------------
  /**
   * Devuelve true si hay tiempo suficiente para procesar otro ítem.
   * @param {Ctx} ctx
   */
  function shouldContinue(ctx) {
    var elapsed = nowMs() - ctx.startTime.getTime();
    var remaining = ctx.config.maxRunTimeMs - elapsed;
    var estimated = estimateNext(ctx.stats, ctx.config, ctx.processedCount);
    var cleanup   = computeCleanupBudgetMs(ctx.config);

    // presupuesto requerido para procesar 1 ítem más + limpieza final
    var required  = (estimated * ctx.config.bufferMultiplier) + cleanup;
    var ok = remaining > required;

    console.info(
      '[EC][' + ctx.executionId + '] ' +
      'Remaining=' + (remaining/1000).toFixed(1) + 's, ' +
      'Est=' + (estimated/1000).toFixed(1) + 's, ' +
      'Buf=' + ctx.config.bufferMultiplier + ', ' +
      'Cleanup=' + (cleanup/1000).toFixed(1) + 's, ' +
      'Need=' + (required/1000).toFixed(1) + 's, ' +
      'OK=' + ok
    );

    return ok;
  }

  /**
   * Marca el inicio de un paso (ítem) y devuelve un token para medir duración.
   * @returns {{ t0: number }}
   */
  function stepStart() {
    return { t0: nowMs() };
  }

  /**
   * Finaliza un paso, actualiza estadísticas y aumenta el contador.
   * @param {Ctx} ctx
   * @param {{ t0: number }} step
   */
  function stepEnd(ctx, step) {
    var dt = Math.max(0, nowMs() - step.t0);
    var s = ctx.stats;

    if (ctx.processedCount === 0) {
      // Primera iteración: inicializamos stats con el valor real
      s.maxTime = dt;
      s.movingAvg = dt;
      s.lastItems = [dt];
    } else {
      // Actualiza máximo
      s.maxTime = Math.max(s.maxTime, dt);

      // Promedio móvil ponderado
      if (ctx.processedCount < 5) {
        s.movingAvg = (s.movingAvg * ctx.processedCount + dt) / (ctx.processedCount + 1);
      } else {
        s.movingAvg = s.movingAvg * 0.8 + dt * 0.2;
      }

      // Últimos items
      s.lastItems = [dt].concat(s.lastItems || []).slice(0, ctx.config.statsWindow);
    }

    ctx.processedCount += 1;
  }

  /** Valida estado actual y repara estados huérfanos.
   * @param {GoogleAppsScript.Properties.Properties} props
   * @param {Required<Config>} cfg
   */
  function validateExecutionState(props, cfg) {
    var status = props.getProperty(K(cfg.namespace, 'EXECUTION_STATUS'));
    var lastStart = props.getProperty(K(cfg.namespace, 'LAST_START'));
    if (status === 'RUNNING' && lastStart) {
      var elapsed = nowMs() - new Date(lastStart).getTime();
      if (elapsed > cfg.repairThresholdMs) {
        console.warn('[EC] Reparando estado huérfano (' + cfg.namespace + ')');
        props.setProperty(K(cfg.namespace, 'EXECUTION_STATUS'), 'IDLE');
        props.setProperty(K(cfg.namespace, 'LAST_REPAIR'), new Date().toISOString());
        props.setProperty(K(cfg.namespace, 'LAST_REPAIR_REASON'), 'RUNNING exceeded threshold');
        return true;
      }
      console.warn('[EC] Ejecución ya en curso (' + cfg.namespace + ')');
      return false;
    }
    return true;
  }

  /** Intenta tomar lock, marca estado RUNNING y carga estadísticas.
   * @param {Date} startTime
   * @param {string} executionId
   * @param {GoogleAppsScript.Lock.Lock} lock
   * @param {GoogleAppsScript.Properties.Properties} props
   * @param {Required<Config>} cfg
   * @returns {TimeStats|null}
   */
  function safeStartup(startTime, executionId, lock, props, cfg) {
    // Intentar tomar lock con breve espera configurable
    if (!lock.tryLock(cfg.lockWaitMs || 0)) {
      console.warn('[EC] Lock activo. Cancelando startup.');
      return null;
    }

    props.setProperties(/** @type {any} */ ({
      [K(cfg.namespace, 'EXECUTION_STATUS')]: 'RUNNING',
      [K(cfg.namespace, 'LAST_START')]: startTime.toISOString(),
      [K(cfg.namespace, 'CURRENT_EXECUTION_ID')]: executionId
    }), true);

    var saved = readJson(props, K(cfg.namespace, 'TIME_STATS')) || {};
    /** @type {TimeStats} */
    var stats = {
      maxTime: typeof saved.maxTime === 'number' ? saved.maxTime : cfg.absoluteMinTimeMs,
      movingAvg: typeof saved.movingAvg === 'number' ? saved.movingAvg : cfg.absoluteMinTimeMs,
      lastItems: Array.isArray(saved.lastItems) ? saved.lastItems : []
    };
    return stats;
  }

  /** Limpieza segura del estado y lock, con reintentos.
   * @param {GoogleAppsScript.Properties.Properties} props
   * @param {GoogleAppsScript.Lock.Lock} lock
   * @param {string} executionId
   * @param {Required<Config>} cfg
   */
  function safeCleanup(props, lock, executionId, cfg) {
    var success = false;

    for (var attempt = 1; attempt <= cfg.cleanupMaxAttempts; attempt++) {
      try {
        if (props.getProperty(K(cfg.namespace, 'CURRENT_EXECUTION_ID')) === executionId) {
          props.setProperties({
            [K(cfg.namespace, 'EXECUTION_STATUS')]: 'IDLE',
            [K(cfg.namespace, 'CURRENT_EXECUTION_ID')]: null
          }, true);
        }
        success = true;
        break;
      } catch (e) {
        console.error(
          '[EC][' + executionId + '] Error limpiando estado (intento ' + attempt + '/' + cfg.cleanupMaxAttempts + '):', 
          e
        );
        Utilities.sleep(cfg.sleepMs); // espera antes de reintentar
      }
    }

    if (!success) {
      console.error('[EC][' + executionId + '] No se pudo limpiar el estado tras varios intentos.');
    }

    try {
      if (lock.hasLock()) lock.releaseLock();
      console.info('[EC][' + executionId + '] Lock liberado y cleanup completado con éxito.');
    } catch (e2) {
      console.error('[EC] Error liberando lock:', e2);
    }
  }

  // -------------------- Funciones a publicar --------------------
  /**
   * Inicia un contexto de ejecución seguro.
   * @param {Config} [config]
   * @returns {Ctx|null} null si no se pudo validar/tomar lock.
   */
  function start(config) {
    var cfg = resolveConfig(config);
    console.time(cfg.startMsg)

    var props = getProps(cfg.propertiesScope);
    var lock = getLock(cfg.lockScope);
    var startTime = new Date();
    var executionId = Utilities.getUuid();

    if (!validateExecutionState(props, cfg)) return null;

    var stats = safeStartup(startTime, executionId, lock, props, cfg);
    if (!stats) return null;

    return /** @type {Ctx} */ ({
      props: props,
      lock: lock,
      startTime: startTime,
      executionId: executionId,
      stats: stats,
      processedCount: 0,
      config: cfg
    });
  }

  /**
   * Ejecuta una tarea aplicando control de tiempo.
   * Detiene cuando no hay tiempo suficiente.
   * @param {Ctx} ctx
   * @param {(args: object) => any} worker Lógica para la tarea
   * @param {object} args Argumentos de la lógica para la tarea
   * @returns {{ value: any, stoppedEarly: boolean, invalidCtx: boolean }}
   */
  function runTask(ctx, worker, args = {}) {
    if (!ctx) {
      return { value: null, invalidCtx: true };
    }
    if (!shouldContinue(ctx)) {
      return { value: null, stoppedEarly: true };
    }
    const step = stepStart();
    const result = worker(args);
    stepEnd(ctx, step);
    return { value: result, stoppedEarly: false };
  }

  /**
   * Ejecuta un bucle sobre un iterable aplicando control de tiempo.
   * Detiene cuando no hay tiempo suficiente.
   * @template T
   * @param {Ctx} ctx
   * @param {Iterable<T>} iterable
   * @param {(args: object) => any} worker  Lógica para cada elemento
   * @param {object} extraArgs  Argumentos adicionales de la lógica para cada elemento
   * @returns {{ successes: any[], stoppedEarly: boolean, invalidCtx: boolean, fails: { item: any, message: string }[] }}
   */
  function runLoop(ctx, iterable, worker, extraArgs = {}) {
    if (!ctx) {
      return { successes: [], stoppedEarly: false, fails: [], invalidCtx: true };
    }

    const successes = [];
    const fails = [];
    let stopped = false;

    for (let item of iterable) {
      try {
        const result = runTask(ctx, worker, { item, ...extraArgs });
        
        if (result.invalidCtx) {
          return { successes, stoppedEarly: false, fails, invalidCtx: true };
        }
        
        if (result.stoppedEarly) {
          stopped = true;
          break;
        }
        
        successes.push(result.value);

      } catch (error) {
        fails.push({ item, message: error && error.message ? error.message : String(error), date: new Date() });
      }
    }

    return { successes, stoppedEarly: stopped, fails, invalidCtx: false };
  }

  /**
   * Guarda estado (si corresponde) y libera recursos.
   * @param {Ctx} ctx
   * @param {{ persistStats?: boolean }} [options]
   */
  function finish(ctx, options) {
    var cfg = ctx.config;
    var persist = (options && typeof options.persistStats === 'boolean') ? options.persistStats : cfg.persistStats;
    try {
      if (persist && ctx.processedCount > 0) {
        writeJson(
          ctx.props,
          K(cfg.namespace, 'TIME_STATS'),
          ctx.stats
        );
      }
    } catch (e) {
      console.error('[EC] Error guardando estadísticas:', e);
    } finally {
      safeCleanup(ctx.props, ctx.lock, ctx.executionId, cfg);
      console.timeEnd(cfg.finishMsg);
    }
  }

  // --- API de testing ---
  const _test = {
    resolveConfig,
    getProps,
    getLock,
    K,
    readJson,
    writeJson,
    estimateNext,
    computeCleanupBudgetMs,
    shouldContinue,
    stepStart,
    stepEnd,
    validateExecutionState,
    safeStartup,
    safeCleanup,
    start,
    runTask,
    runLoop,
    finish,
  };

  // -------------------- API pública --------------------
  var api = {
    start,
    runTask,
    runLoop,
    finish,
    _test,
  };

  return api;
})();

// -------------------- Ejemplos de uso --------------------
/**
 * Ejemplo 1: Procesar archivos de una carpeta
 */
function ejemploArchivos() {
  var folder = DriveApp.getFolderById('REEMPLAZAR_ID');
  var files = [];
  var it = folder.getFiles();
  while (it.hasNext()) files.push(it.next());

  const ctx = ExecutionController.start({ namespace: 'FILES' });
  ExecutionController.runLoop(ctx, files, function({ item: file }) {
    // Lógica de procesamiento por archivo
    // ...
    // SpreadsheetApp.flush(); etc.
  });
  ExecutionController.finish(ctx);
}

/**
 * Ejemplo 2: Procesar filas de una hoja
 */
function ejemploFilas() {
  var sh = SpreadsheetApp.getActiveSheet();
  var values = sh.getDataRange().getValues();
  const ctx = ExecutionController.start({ namespace: 'ROWS', estimator: 'hybrid' });
  ExecutionController.runLoop(ctx, values, function ({ item: row }) {
    // procesar fila
    // ...
  });
  ExecutionController.finish(ctx);
}

/**
 * Ejemplo 3: Uso de la API de bajo nivel
 */
function ejemploBajoNivel() {
  var ctx = ExecutionController.start({ namespace: 'LOWLEVEL', propertiesScope: 'script', lockScope: 'script' });
  if (!ctx) return;
  try {
    for (var i = 0; i < 100000; i++) {
      const result = ExecutionController.runTask(ctx, (args) => {
        // Trabajo unitario
        Utilities.sleep(10); // simula
      })
      if (result.stoppedEarly) break;
    }
  } finally {
    ExecutionController.finish(ctx);
  }
}

