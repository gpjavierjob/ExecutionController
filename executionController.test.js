/**
 * Tests completos para ExecutionController usando tu mini-framework
 * Incluye mocks de PropertiesService y LockService
 */

function testExecutionController() {

  // ----------------- MOCKS -----------------
  const mockPropsFactory = () => {
    const store = {};
    return {
      setProperty: (key, value) => { store[key] = value; },
      setProperties: (obj) => { for (let k in obj) store[k] = obj[k]; },
      getProperty: (key) => store[key] || null,
      deleteProperty: (key) => { delete store[key]; },
    };
  }

  const mockLockFactory = () => {
    return {
      locked: false,
      tryLock() { if (!this.locked) { this.locked = true; return true; } return false; },
      hasLock() { return this.locked; },
      releaseLock() { this.locked = false; }
    };
  };

  // ----------------- TESTS -----------------

  Utils.describe("ExecutionController._test.resolveConfig", function() {
    Utils.it("Devuelve defaults si no se pasa config", function() {
      const cfg = ExecutionController._test.resolveConfig();
      Utils.assertEquals(cfg.namespace, "DEFAULT");
      Utils.assertEquals(cfg.maxRunTimeMs, 348000);
      Utils.assertEquals(cfg.safetyMargin, 0.25);
    });

    Utils.it("Sobrescribe defaults con valores pasados", function() {
      const cfg = ExecutionController._test.resolveConfig({ namespace: "TEST", maxRunTimeMs: 1000 });
      Utils.assertEquals(cfg.namespace, "TEST");
      Utils.assertEquals(cfg.maxRunTimeMs, 1000);
      Utils.assertEquals(cfg.safetyMargin, 0.25);
    });
  });

  Utils.describe("ExecutionController._test.K", function() {
    Utils.it("Concatena correctamente clave y namespace", function() {
      const key = ExecutionController._test.K("NS", "MYKEY");
      Utils.assertEquals(key, "MYKEY_NS");
    });
  });

  Utils.describe("ExecutionController._test.readJson & writeJson", function() {
    Utils.it("Escribe y lee un objeto JSON correctamente", function() {
      const props = mockPropsFactory();
      const key = "TEST_KEY";
      const obj = { a: 1, b: "x" };
      ExecutionController._test.writeJson(props, key, obj);
      const read = ExecutionController._test.readJson(props, key);
      Utils.assertEquals(read, obj);
    });

    Utils.it("Devuelve null si no hay valor o JSON inválido", function() {
      const props = mockPropsFactory();
      props.setProperty("BAD", "{not:json}");
      const val = ExecutionController._test.readJson(props, "BAD");
      Utils.assertEquals(val, null);
    });
  });

  Utils.describe("ExecutionController._test.estimateNext", function() {
    Utils.it("Devuelve estimación con max", function() {
      const stats = { maxTime: 100, movingAvg: 50, lastItems: [30] };
      const cfg = { estimator: "max", safetyMargin: 0.1, absoluteMinTimeMs: 20 };
      const est = ExecutionController._test.estimateNext(stats, cfg, 5);
      Utils.assertTrue(est >= 100, "La estimación debe ser >= maxTime");
    });

    Utils.it("Devuelve estimación mínima cuando no hay stats", function() {
      const stats = { maxTime: 0, movingAvg: 0, lastItems: [] };
      const cfg = { estimator: "max", safetyMargin: 0, absoluteMinTimeMs: 50 };
      const est = ExecutionController._test.estimateNext(stats, cfg, 0);
      Utils.assertTrue(est >= 50);
    });
  });

  Utils.describe("ExecutionController._test.computeCleanupBudgetMs", function() {
    Utils.it("Calcula correctamente la sobrecarga de limpieza", function() {
      const cfg = { cleanupMaxAttempts: 3, sleepMs: 10, cleanupOverheadMs: 5 };
      const budget = ExecutionController._test.computeCleanupBudgetMs(cfg);
      Utils.assertEquals(budget, 25); // (3-1)*10 + 5 = 25
    });
  });

  Utils.describe("ExecutionController._test.stepStart & stepEnd", function() {
    Utils.it("Actualiza stats correctamente después de un paso", function() {
      const ctx = {
        processedCount: 0,
        stats: { maxTime: 0, movingAvg: 0, lastItems: [] },
        config: { safetyMargin: 0.1, statsWindow: 5 }
      };
      const step = ExecutionController._test.stepStart();
      Utilities.sleep(10); // simula trabajo
      ExecutionController._test.stepEnd(ctx, step);

      Utils.assertTrue(ctx.processedCount === 1, "processedCount debe incrementarse");
      Utils.assertTrue(ctx.stats.lastItems.length === 1, "Debe guardar 1 último item");
      Utils.assertTrue(ctx.stats.maxTime > 0);
      Utils.assertTrue(ctx.stats.movingAvg > 0);
    });
  });

  Utils.describe("ExecutionController._test.validateExecutionState", function() {
    Utils.it("Devuelve true cuando estado está limpio", function() {
      const props = mockPropsFactory();
      const cfg = { namespace: "X", repairThresholdMs: 100 };
      const res = ExecutionController._test.validateExecutionState(props, cfg);
      Utils.assertTrue(res);
    });

    Utils.it("Repara estado huérfano cuando excede umbral", function() {
      const props = mockPropsFactory();
      const cfg = { namespace: "X", repairThresholdMs: 1 };
      props.setProperty("EXECUTION_STATUS_X", "RUNNING");
      props.setProperty("LAST_START_X", new Date(Date.now() - 2000).toISOString());
      const res = ExecutionController._test.validateExecutionState(props, cfg);
      Utils.assertTrue(res);
      Utils.assertEquals(props.getProperty("EXECUTION_STATUS_X"), "IDLE");
    });
  });

  Utils.describe("ExecutionController._test.safeStartup", function() {
    Utils.it("Devuelve stats correctamente con mock", function() {
      const props = mockPropsFactory();
      const lock = mockLockFactory();
      const stats = ExecutionController._test.safeStartup(new Date(), "id1", lock, props, { absoluteMinTimeMs: 50 });
      Utils.assertTrue(stats.maxTime >= 50);
      Utils.assertTrue(stats.movingAvg >= 50);
      Utils.assertTrue(Array.isArray(stats.lastItems));
    });
  });

  Utils.describe("ExecutionController._test.safeCleanup", function() {
    Utils.it("Libera lock y limpia estado correctamente", function() {
      const props = mockPropsFactory();
      const lock = mockLockFactory();
      props.setProperty("CURRENT_EXECUTION_ID_DEFAULT", "id1");
      props.setProperty("EXECUTION_STATUS_DEFAULT", "RUNNING");
      ExecutionController._test.safeCleanup(props, lock, "id1", { cleanupMaxAttempts: 1, sleepMs: 1, cleanupOverheadMs: 0, namespace: "DEFAULT" });
      Utils.assertEquals(props.getProperty("EXECUTION_STATUS_DEFAULT"), "IDLE");
      Utils.assertFalse(lock.hasLock());
    });
  });

  Utils.describe("ExecutionController._test.shouldContinue", function () {
    Utils.it("Devuelve true en primera ejecución sin estadísticas previas", function () {
      const baseTime = new Date();
      const ctx = {
        startTime: new Date(baseTime.getTime() - 1000), // empezó hace 1s
        processedCount: 0, // primera iteración
        stats: { maxTime: 0, movingAvg: 0, lastItems: [] }, // sin datos previos
        config: {
          maxRunTimeMs: 350000,
          bufferMultiplier: 1.5,
          cleanupMaxAttempts: 3,
          cleanupOverheadMs: 200,
          sleepMs: 2000,
          safetyMargin: 0.25,
          absoluteMinTimeMs: 30000 // 30s como mínimo por ítem
        }
      };

      const result = ExecutionController._test.shouldContinue(ctx);
      Utils.assertTrue(result, "shouldContinue debe devolver true si es la primera ejecución y hay tiempo suficiente");
    });

    Utils.it("Devuelve true si hay suficiente tiempo para procesar un ítem", function () {
      const baseTime = new Date();
      const ctx = {
        startTime: new Date(baseTime.getTime() - 1000), // empezó hace 1s
        processedCount: 5,
        stats: { maxTime: 500, movingAvg: 400, lastItems: [300, 400, 500] },
        config: {
          maxRunTimeMs: 350000,           // ~5.8 min
          bufferMultiplier: 1.5,
          cleanupMaxAttempts: 3,
          cleanupOverheadMs: 200,
          sleepMs: 2000,
          safetyMargin: 0.25
        }
      };

      const result = ExecutionController._test.shouldContinue(ctx);
      Utils.assertTrue(result, "shouldContinue debe devolver true cuando hay tiempo suficiente");
    });

    Utils.it("Devuelve false si queda justo el tiempo estimado más buffer", function () {
      const baseTime = new Date();
      const estimated = 1000 * 1.5; // simula estimación * buffer
      const elapsed = 350000 - estimated; // tiempo transcurrido justo para que remaining = required

      const ctx = {
        startTime: new Date(baseTime.getTime() - elapsed),
        processedCount: 5,
        stats: { maxTime: 1000, movingAvg: 1000, lastItems: [1000] },
        config: {
          maxRunTimeMs: 350000,
          bufferMultiplier: 1.5,
          cleanupMaxAttempts: 3,
          cleanupOverheadMs: 200,
          sleepMs: 2000,
          safetyMargin: 0.0
        }
      };

      const result = ExecutionController._test.shouldContinue(ctx);
      Utils.assertFalse(result, "shouldContinue debe devolver false cuando queda justo lo requerido");
    });

    Utils.it("Devuelve false si no hay tiempo suficiente", function () {
      const baseTime = new Date();
      const ctx = {
        startTime: new Date(baseTime.getTime() - 349500), // casi todo el tiempo consumido
        processedCount: 5,
        stats: { maxTime: 5000, movingAvg: 4000, lastItems: [3000] },
        config: {
          maxRunTimeMs: 350000,
          bufferMultiplier: 1.5,
          cleanupMaxAttempts: 3,
          cleanupOverheadMs: 200,
          sleepMs: 2000,
          safetyMargin: 0.25
        }
      };

      const result = ExecutionController._test.shouldContinue(ctx);
      Utils.assertFalse(result, "shouldContinue debe devolver false cuando no hay tiempo suficiente");
    });

    Utils.it("Usa bootstrapFactor para primeras iteraciones si processedCount < 2", function () {
      const baseTime = new Date();
      const ctx = {
        startTime: new Date(baseTime.getTime() - 1000),
        processedCount: 1, // < 2
        stats: { maxTime: 1000, movingAvg: 800, lastItems: [900] },
        config: {
          maxRunTimeMs: 350000,
          bufferMultiplier: 1.5,
          cleanupMaxAttempts: 3,
          cleanupOverheadMs: 200,
          sleepMs: 2000,
          safetyMargin: 0.25
        }
      };

      const result = ExecutionController._test.shouldContinue(ctx);
      Utils.assertTrue(result, "shouldContinue debe considerar bootstrapFactor y devolver true");
    });

  });

  Utils.describe("ExecutionController._test.start, runTask, runLoop, finish", function() {
    Utils.it("Ciclo completo con mocks (valores realistas)", function() {
      const baseTime = new Date();
      const props = mockPropsFactory();
      const lock = mockLockFactory();

      const ctx = {
        props,
        lock,
        startTime: new Date(baseTime.getTime() - 1000), // empezó hace 1s
        executionId: "id123",
        stats: {
          maxTime: 10,           // ms por ítem realista
          movingAvg: 12,
          lastItems: [10, 15, 12]
        },
        processedCount: 0,
        config: {
          namespace: "DEFAULT",
          bufferMultiplier: 1.5,
          maxRunTimeMs: 350000,   // 5.8 min
          cleanupMaxAttempts: 1,
          cleanupOverheadMs: 200,
          sleepMs: 1,
          persistStats: true,
          statsWindow: 5,
          safetyMargin: 0.25,
          absoluteMinTimeMs: 1    // pequeño valor para primera ejecución
        }
      };

      // --- runTask ---
      const resTask = ExecutionController._test.runTask(ctx, ({item}) => item*2, { item: 3 });
      Utils.assertEquals(resTask.value, 6);

      // --- runLoop ---
      const loopRes = ExecutionController._test.runLoop(ctx, [1,2,3], ({item}) => item+1);
      Utils.assertEquals(loopRes.successes, [2,3,4]);
      Utils.assertFalse(loopRes.stoppedEarly);

      // --- finish ---
      ExecutionController._test.finish(ctx, { persistStats: true });
      // const saved = JSON.parse(ctx.props.getProperty(ExecutionController._test.K(ctx.config.namespace, "TIME_STATS")));
      const saved = ExecutionController._test.readJson(
        ctx.props, ExecutionController._test.K(ctx.config.namespace, "TIME_STATS"));
      Utils.assertTrue(saved.maxTime >= 0);
      Utils.assertTrue(Array.isArray(saved.lastItems) && saved.lastItems.length > 0);
    });
  });

  // ----------------- FIN DE TESTS -----------------
  Utils.endTests();
}
