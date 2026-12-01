/* Saltline — systemic gameplay layer.
 *
 * Loaded after the original game bundle. It never rewrites the core game;
 * it observes window.__G, adds a Port Systems simulation on top, and uses
 * small hooks exposed by the bundle:
 *   window.__SL_PERCEPTION(enemy, playerEye, distance) -> boolean
 *   window.__SL_CUT(relayRunObject) -> void
 */
(() => {
  'use strict';

  const CFG = {
    zoneOrder: ['yard', 'shed', 'quay'],
    zoneLabel: { yard: 'A 堆场', shed: 'B 仓库', quay: 'C 码头' },
    zoneName: { yard: '堆场', shed: '仓库', quay: '码头', gate: '闸口' },
    alertNames: ['平静', '警觉', '搜捕', '封锁'],
    alertThresholds: [3, 8, 15],
    alertDecayAfter: 40,
    alertDecayRate: 0.9,
    budgets: [0, 2, 5, 9],
    spawnDelay: [99, 18, 12, 8],
    maxAlive: 9,
    perception: {
      gullLit: 45,
      gullDark: 16,
      hound: 20,
      crouch: 0.72,
      sprint: 1.12,
      houndCrouch: 0.68,
    },
    noise: {
      walk: 5.5,
      sprint: 14,
      shot: 34,
      relay: 9,
      overload: 46,
      decoy: 26,
      indoor: 1.35,
      outdoor: 0.8,
    },
    decoyCooldown: 8,
    checkInDelay: 45,
    backupDelay: 60,
  };

  const V = (x, y, z) => new THREE.Vector3(x, y, z);
  let THREE = null;
  let G = null;
  let S = null;
  let booted = false;
  let errored = false;

  /* ------------------------------------------------------------------ boot */

  function waitForGame() {
    const started = performance.now();
    const timer = setInterval(() => {
      if (window.__ready && window.__G && window.__G.game && window.__G.level) {
        clearInterval(timer);
        try {
          init(window.__G);
        } catch (err) {
          console.error('[saltline] systems init failed', err);
          errored = true;
        }
      } else if (performance.now() - started > 90000) {
        clearInterval(timer);
        console.warn('[saltline] systems gave up waiting for __G');
      }
    }, 150);
  }

  /* --------------------------------------------------------- perception hook */

  window.__SL_INTERLOCK_ACTIVE = () => !!(S && S.interlock > 0);

  window.__SL_PERCEPTION = (enemy) => {
    if (!S || !G || !G.player || !enemy) return true;
    if (G.player.alive === false) return false;
    const player = G.player;
    const eyePos = player.eye || player.pos;
    const sensor = (enemy && (enemy.sensor || enemy.pos)) || null;
    const distance = eyePos && sensor ? Math.hypot(eyePos.x - sensor.x, eyePos.y - sensor.y, eyePos.z - sensor.z) : 0;
    const zone = zoneAt(player.pos);
    const powered = zone === 'gate' || !S.zones[zone] || S.zones[zone].power !== false;
    let range;
    if (enemy.type === 'gull') {
      range = powered ? CFG.perception.gullLit : CFG.perception.gullDark;
      if (player.crouching) range *= CFG.perception.crouch;
      if (player.sprinting) range *= CFG.perception.sprint;
    } else if (enemy.type === 'hound') {
      range = CFG.perception.hound;
      if (player.crouching) range *= CFG.perception.houndCrouch;
      if (player.sprinting) range *= CFG.perception.sprint;
    } else {
      return true;
    }
    return distance <= range;
  };

  /* ------------------------------------------------------------------ state */

  function makeState() {
    return {
      t: 0,
      started: false,
      zones: {
        yard: { power: true, backupAt: -1 },
        shed: { power: true, backupAt: -1 },
        quay: { power: true, backupAt: -1 },
      },
      alert: {
        score: 0,
        level: 0,
        lastStimulus: -999,
        lastDetect: -999,
        lastShot: -999,
        lastPos: null,
        responses: 0,
        spawnT: 99,
      },
      commsDown: false,
      lockdown: false,
      hackingId: null,
      interlock: 0,
      overload: null,
      hack: null,
      tutorialShown: false,
      flood: { open: false, plane: null, orig: null },
      backupAt: -1,
      exposure: 1,
      baseExposure: 1,
      lastFoot: 0,
      decoyCd: 0,
      decoys: [],
      rings: [],
      interactables: [],
      breakers: {},
      terminals: {},
      sluice: null,
      checks: [],
      crane: null,
      overloadingId: null,
      silentKills: 0,
      hud: null,
      lastHud: 0,
      lastLight: 0,
      lastState: 'title',
      evac: { active: false, remaining: 0, total: 0 },
      failed: false,
      failKind: null,
      capturePending: false,
      lastHitAt: -999,
      lastHealth: 100,
      keepOnNextStart: false,
      skipNextReset: false,
      retrySpawns: 0,
      retrySpawnT: 0,
    };
  }

  /* ---------------------------------------------------------------- helpers */

  function now() {
    return G && G.time ? G.time.t : performance.now() / 1000;
  }

  function dist2D(a, b) {
    return Math.hypot(a.x - b.x, a.z - b.z);
  }

  function dist3D(a, b) {
    return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
  }

  function player() {
    return G && G.player ? G.player : null;
  }

  function zoneAt(p) {
    if (!p || !G.level.zones) return 'yard';
    for (const z of G.level.zones) {
      if (
        p.x >= z.min[0] && p.x <= z.max[0] &&
        p.z >= z.min[1] && p.z <= z.max[1]
      ) return z.name;
    }
    return 'yard';
  }

  function inShed(p) {
    return zoneAt(p) === 'shed';
  }

  function safeCall(obj, method, args, label) {
    if (!obj || typeof obj[method] !== 'function') return null;
    try {
      return obj[method](...(args || []));
    } catch (err) {
      console.warn('[saltline] ' + (label || method) + ' failed', err);
      return null;
    }
  }

  function message(text, secs) {
    safeCall(G.hud, 'message', [text, secs || 3]);
  }

  function radio(text, secs) {
    safeCall(G.hud, 'radio', [text, secs || 3.6]);
  }

  function warn(text, secs) {
    safeCall(G.hud, 'warn', [text, secs || 2.8]);
  }

  function isPlaying() {
    return !!(G && G.game && G.game.state === 'playing');
  }

  function findWalkableNear(pos, radius, from, avoid) {
    const nav = G.physics && G.physics.nav;
    const pt = (p) => Array.isArray(p) ? { x: p[0], z: p[1] } : p;
    pos = pt(pos); from = from ? pt(from) : null; avoid = avoid ? pt(avoid) : null;
    const x0 = from ? from.x : pos.x;
    const z0 = from ? from.z : pos.z;
    if (nav && nav.isWalkable && nav.isWalkable(x0, z0) && (!avoid || dist2D({ x: x0, z: z0 }, avoid) > (avoid.r || 0))) {
      return { x: x0, z: z0 };
    }
    const steps = Math.max(1, Math.round((radius || 6) / 0.5));
    for (let r = 1; r <= steps; r++) {
      const rad = r * 0.5;
      for (let i = 0; i < 16; i++) {
        const a = (i / 16) * Math.PI * 2;
        const x = x0 + Math.cos(a) * rad;
        const z = z0 + Math.sin(a) * rad;
        if (avoid && Math.hypot(x - avoid.x, z - avoid.z) < (avoid.r || 0)) continue;
        if (!nav || !nav.isWalkable || nav.isWalkable(x, z)) return { x, z };
      }
    }
    return { x: x0, z: z0 };
  }

  function makeMaterial(name, color) {
    try {
      const m = G.mats.get(name);
      if (m) return m;
    } catch (e) { /* ignore */ }
    return new THREE.MeshStandardMaterial({ color: color || 0x777777, roughness: 0.7, metalness: 0.2 });
  }

  function makeEmissive(color, intensity) {
    try {
      const m = G.mats.emissive(color, intensity);
      if (m) return m.clone();
    } catch (e) { /* ignore */ }
    return new THREE.MeshBasicMaterial({ color });
  }

  function makeLabel(text, color) {
    const c = document.createElement('canvas');
    c.width = 256;
    c.height = 64;
    const ctx = c.getContext('2d');
    ctx.clearRect(0, 0, 256, 64);
    ctx.font = '600 28px "Microsoft YaHei", "PingFang SC", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = color || '#e8e4da';
    ctx.shadowColor = 'rgba(0,0,0,.85)';
    ctx.shadowBlur = 6;
    ctx.fillText(text, 128, 33);
    const tex = new THREE.CanvasTexture(c);
    tex.needsUpdate = true;
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, toneMapped: false });
    const sp = new THREE.Sprite(mat);
    sp.scale.set(1.55, 0.39, 1);
    return sp;
  }

  /* ------------------------------------------------------------------- init */

  function init(game) {
    if (booted) return;
    G = game;
    THREE = G.THREE;
    if (!THREE) throw new Error('THREE missing from __G');
    S = makeState();
    S.baseExposure = typeof G.render.exposure === 'number' ? G.render.exposure : 1;
    S.exposure = S.baseExposure;
    booted = true;

    window.__SL_COMMS_DOWN = false;
    window.__SL_SILENT_CUT = false;
    buildHud();
    buildBreakers();
    buildTerminals();
    buildSluice();
    buildCrane();
    setupEvents();
    hookUpdate();

    window.SALTLINE_SYS = {
      state: S,
      cfg: CFG,
      togglePower: (z) => setPower(z, !S.zones[z].power, 'debug'),
      throwDecoy,
      overloadNearRelay: () => beginOverload(),
      cutRelay: (id) => debugCut(id),
      stimulus: (n) => stimulus(n || 1, 'debug', player() && player().pos),
      spawnReinforcement: () => spawnReinforcement('debug'),
      updateHud,
      tick: (dt) => update(dt || 0.016),
      interact: () => { const b = bestInteractable(); if (!b) return null; b.it.action(); return b.it.label; },
      takedown: () => tryTakedown(),
      useCrane: () => useCrane(),
    };

    console.log('[saltline] port systems online');
  }

  /* ------------------------------------------------------------------- hook */

  function hookUpdate() {
    if (!G.game || G.game.__sysHooked) return;
    if (typeof G.game.start === 'function') {
      const originalStart = G.game.start;
      G.game.start = function (opts) {
        const keep = !!S.keepOnNextStart;
        resetRun({ keepPressure: keep });
        S.skipNextReset = true;
        return originalStart.call(this, opts);
      };
    }
    const original = G.game.update;
    if (typeof original !== 'function') return;
    G.game.__sysHooked = true;
    G.game.update = function (dt) {
      const result = original.call(this, dt);
      if (!errored) {
        try {
          update(dt);
        } catch (err) {
          errored = true;
          console.error('[saltline] systems update threw', err);
        }
      }
      return result;
    };
  }

  function setupEvents() {
    G.events.on('game:state', (p) => {
      const st = p && p.state;
      const prev = p && p.prev;
      if (!st) return;
      if (S.skipNextReset) {
        S.skipNextReset = false;
      } else if (st === 'intro') {
        resetRun({ keepPressure: prev === 'dead' });
      } else if (st === 'playing' && prev !== 'intro' && prev !== 'paused') {
        resetRun({ keepPressure: prev === 'dead' });
      }
      S.lastState = st;
      updateHud();
    });
    G.events.on('objective:done', (p) => onRelayCut(p));
    G.events.on('objective:all', () => startEvacuation());
    G.events.on('enemy:spawn', (p) => {
      if (p && p.enemy) ensureEnemyLight(p.enemy);
    });
    G.events.on('enemy:killed', (p) => {
      const e = p && p.enemy;
      if (e && e.__sysLight) e.__sysLight.visible = false;
      stimulus(1.1, 'kill', p && p.pos);
    });
    G.events.on('enemy:alert', (p) => {
      const t = now();
      if (t - S.alert.lastDetect < 2.5) return;
      S.alert.lastDetect = t;
      stimulus(1.6, 'spotted', p && p.enemy && p.enemy.lastKnown ? p.enemy.lastKnown : null);
    });
    G.events.on('weapon:fire', (p) => {
      const pos = (p && (p.origin || p.muzzle)) || (player() && player().pos);
      if (!pos) return;
      emitNoise(pos, CFG.noise.shot, 'shot', { ring: false });
      const t = now();
      if (t - S.alert.lastShot > 1.1) {
        S.alert.lastShot = t;
        stimulus(0.7, 'shot', pos);
      }
    });
    G.events.on('player:hit', () => {
      S.lastHitAt = now();
      stimulus(2.4, 'player-hit', player() && player().pos);
    });
    G.events.on('player:dead', () => {
      const p = player();
      if (!p || !S.lockdown) return;
      const near = ((G.enemies && G.enemies.list) || []).some((e) => e && e.alive && e.type === 'hound' && dist2D(e.pos, p.pos) < 5.5);
      if (near) S.capturePending = true;
    });
    G.events.on('explosion', (p) => {
      const pos = p && (p.pos || p.point);
      if (pos) emitNoise(pos, CFG.noise.overload, 'explosion', { ring: true });
      stimulus(3.5, 'explosion', pos);
    });
  }

  function resetRun(opts) {
    const keep = !!(opts && opts.keepPressure);
    const snap = keep ? {
      score: S.alert.score,
      level: S.alert.level,
      zones: CFG.zoneOrder.map((z) => [z, S.zones[z].power]),
      flood: S.flood.open,
      backupAt: S.backupAt,
    } : null;

    S.alert.score = 0;
    S.alert.level = 0;
    S.alert.lastStimulus = -999;
    S.alert.lastDetect = -999;
    S.alert.lastShot = -999;
    S.alert.responses = 0;
    S.alert.spawnT = 99;
    S.alert.lastPos = null;
    S.commsDown = false;
    S.lockdown = false;
    window.__SL_COMMS_DOWN = false;
    window.__SL_SILENT_CUT = false;
    S.backupAt = -1;
    S.decoyCd = 0;
    S.overloadingId = null;
    S.hackingId = null;
    S.interlock = 0;
    S.overload = null;
    S.hack = null;
    S.silentKills = 0;
    S.failed = false;
    S.failKind = null;
    S.capturePending = false;
    S.evac.active = false;
    S.evac.remaining = 0;
    S.evac.total = 0;
    S.lastHitAt = -999;
    S.lastHealth = 100;
    S.retrySpawns = 0;
    S.retrySpawnT = 0;
    hideFailure();
    resetFlood();
    updateTerminals();
    S.checks.length = 0;
    for (const z of CFG.zoneOrder) {
      S.zones[z].power = true;
      S.zones[z].backupAt = -1;
      updateBreakerVisual(z);
    }
    for (const d of S.decoys) removeObject(d.mesh);
    S.decoys.length = 0;
    for (const r of S.rings) removeObject(r.mesh);
    S.rings.length = 0;
    if (S.crane) resetCrane();
    S.exposure = S.baseExposure;

    if (snap) {
      S.alert.score = snap.score;
      S.alert.level = snap.level;
      S.alert.lastStimulus = now();
      S.alert.responses = 0;
      S.alert.spawnT = 1.5;
      for (const [z, pw] of snap.zones) {
        S.zones[z].power = pw;
        updateBreakerVisual(z);
      }
      if (snap.flood) openFlood(true);
      if (snap.backupAt > 0) S.backupAt = snap.backupAt;
      S.retrySpawns = Math.min(3, snap.level || 0);
      S.retrySpawnT = 2;
      message('重试 — 警戒保持在「' + CFG.alertNames[snap.level] + '」', 4);
    }
    S.keepOnNextStart = false;
    updateHud();
  }

  /* -------------------------------------------------------------- power grid */

  function buildBreakers() {
    for (const zone of CFG.zoneOrder) {
      const objective = (G.level.objectives || []).find((o) => o.zone === zone);
      if (!objective) continue;
      const base = objective.pos;
      const spot = findWalkableNear(base, 6, null, { x: base.x, z: base.z, r: 2.8 });
      const y = base.y || 0;

      const group = new THREE.Group();
      group.position.set(spot.x, y, spot.z);
      group.rotation.y = Math.atan2(base.x - spot.x, base.z - spot.z);

      const box = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.78, 0.24), makeMaterial('paint_yellow', 0xffc24a));
      box.position.y = 0.39;
      box.castShadow = true;
      group.add(box);

      const face = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.44, 0.03), makeMaterial('steel_dark', 0x2b3237));
      face.position.set(0, 0.44, 0.135);
      group.add(face);

      const indicator = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.055, 0.035), makeEmissive(0x6bff9c, 3));
      indicator.position.set(0.13, 0.65, 0.145);
      group.add(indicator);

      const label = makeLabel('电力 · ' + CFG.zoneName[zone], '#ffc977');
      label.position.set(0, 1.45, 0);
      group.add(label);

      G.scene.add(group);
      try {
        G.physics.addBox(
          [spot.x - 0.3, y, spot.z - 0.2],
          [spot.x + 0.3, y + 0.85, spot.z + 0.2],
          { surface: 'metal', tag: 'sys-breaker' }
        );
      } catch (e) { /* ignore */ }

      S.breakers[zone] = { group, indicator, pos: new THREE.Vector3(spot.x, y, spot.z), zone };
      S.interactables.push({
        kind: 'breaker',
        zone,
        pos: new THREE.Vector3(spot.x, y + 0.7, spot.z),
        radius: 2.6,
        label: '切换电力 · ' + CFG.zoneName[zone],
        action: () => setPower(zone, !S.zones[zone].power, 'breaker'),
      });
    }
  }

  function updateBreakerVisual(zone) {
    const b = S.breakers[zone];
    if (!b) return;
    const on = S.zones[zone].power;
    if (b.indicator && b.indicator.material) {
      b.indicator.material.color.setHex(on ? 0x6bff9c : 0xff5a40);
    }
  }

  function setPower(zone, on, cause, opts) {
    const z = S.zones[zone];
    if (!z || z.power === on) return;
    if (on && zone === 'yard' && S.flood.open && cause !== 'debug') {
      message('积水未退 — 无法恢复电力', 3);
      return;
    }
    const quiet = opts && opts.quiet;
    z.power = !!on;
    updateBreakerVisual(zone);

    if (!quiet) {
      if (on) {
        message(CFG.zoneLabel[zone] + ' 电力恢复', 3);
      } else {
        message(CFG.zoneLabel[zone] + ' 电力中断', 3);
      }
    }

    if (!on && zone === 'yard' && !S.zones.shed.power) scheduleBackup();
    if (!on && !quiet) stimulus(cause === 'relay' ? 0 : 1.6, 'power-' + zone, S.breakers[zone] && S.breakers[zone].pos);
    if (!on && cause === 'relay') scheduleBackup();
    updateHud();
  }

  function scheduleBackup() {
    if (S.backupAt > 0) return;
    if (S.zones.shed.power) return;
    S.backupAt = now() + CFG.backupDelay;
    message('仓库备用电源将在 ' + CFG.backupDelay + ' 秒后启动', 4);
  }

  function tickBackup() {
    if (S.backupAt <= 0) return;
    if (S.zones.shed.power) {
      S.backupAt = -1;
      return;
    }
    if (now() >= S.backupAt) {
      S.backupAt = -1;
      setPower('shed', true, 'backup', { quiet: false });
      radio('仓库备用电源已启动。灯光恢复。', 3.4);
      stimulus(0.8, 'backup', S.breakers.shed && S.breakers.shed.pos);
    }
  }

  /* --------------------------------------------------------------- terminals */

  function buildTerminals() {
    for (const zone of CFG.zoneOrder) {
      const objective = (G.level.objectives || []).find((o) => o.zone === zone);
      if (!objective) continue;
      const base = objective.pos;
      const y = base.y || 0;
      const breaker = S.breakers[zone];
      const avoid = breaker ? { x: breaker.pos.x, z: breaker.pos.z, r: 4.0 } : null;
      const spot = findWalkableNear(base, 10, null, avoid);

      const group = new THREE.Group();
      group.position.set(spot.x, y, spot.z);
      group.rotation.y = Math.atan2(base.x - spot.x, base.z - spot.z);

      const pedestal = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.95, 0.34), makeMaterial('steel_dark', 0x2b3237));
      pedestal.position.y = 0.475;
      pedestal.castShadow = true;
      group.add(pedestal);

      const screenMat = makeEmissive(0x6bff9c, 2.4);
      const screen = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.22, 0.03), screenMat);
      screen.position.set(0, 1.02, 0.185);
      group.add(screen);

      const label = makeLabel('维护终端', '#8fd8ff');
      label.position.set(0, 1.55, 0);
      group.add(label);

      G.scene.add(group);
      try {
        G.physics.addBox(
          [spot.x - 0.3, y, spot.z - 0.2],
          [spot.x + 0.3, y + 1.0, spot.z + 0.2],
          { surface: 'metal', tag: 'sys-terminal' }
        );
      } catch (e) { /* ignore */ }

      S.terminals[zone] = { group, screen, pos: new THREE.Vector3(spot.x, y, spot.z) };
      S.interactables.push({
        kind: 'terminal',
        zone,
        pos: new THREE.Vector3(spot.x, y + 0.8, spot.z),
        radius: 2.6,
        label: '骇入中继 · ' + CFG.zoneName[zone],
        action: () => beginHack(zone),
      });
    }
  }

  function beginHack(zone) {
    if (!isPlaying()) return false;
    if (S.interlock > 0) {
      message('网络重同步中 — 无法骇入中继', 2.4);
      return false;
    }
    if (S.overload || S.hack) return false;
    const list = (G.game && G.game.run && G.game.run.relays) || [];
    const relay = list.find((r) => r.o && r.o.zone === zone);
    if (!relay || relay.cut) return false;
    if (!S.zones[zone] || !S.zones[zone].power) {
      message('终端无电 — 先恢复该区域电力', 3);
      return false;
    }
    const terminal = S.terminals[zone];
    S.hack = { zone, relay, t: 0, dur: 3.4, pos: terminal ? terminal.pos : relay.o.pos };
    message('骇入开始 — 保持在终端旁，区域需有电', 3);
    updateHud();
    return true;
  }

  function tickHack(dt) {
    const h = S.hack;
    if (!h) return;
    const p = player();
    if (!isPlaying() || !p || h.relay.cut || S.interlock > 0 || !S.zones[h.zone] || !S.zones[h.zone].power || dist2D(p.pos, h.pos) > 3.2) {
      S.hack = null;
      message('骇入中断 — 离开终端或断电', 2.4);
      updateHud();
      return;
    }
    h.t += dt;
    if (h.t >= h.dur) {
      const relay = h.relay;
      const zone = h.zone;
      S.hack = null;
      completeHack(relay, zone);
    }
  }

  function completeHack(relay, zone) {
    S.hackingId = relay.id;
    window.__SL_SILENT_CUT = true;
    try {
      if (typeof window.__SL_CUT === 'function') window.__SL_CUT(relay);
    } finally {
      S.hackingId = null;
      window.__SL_SILENT_CUT = false;
    }
    message('中继已被骇入 — 无噪音', 3);
    stimulus(0.2, 'hack', relay.o.pos);
    updateHud();
  }

  function updateTerminals() {
    for (const zone of CFG.zoneOrder) {
      const t = S.terminals[zone];
      if (!t || !t.screen || !t.screen.material) continue;
      t.screen.material.color.setHex(S.zones[zone].power ? 0x6bff9c : 0xff5a40);
    }
  }

  /* ------------------------------------------------------------------ water */

  function buildSluice() {
    const objective = (G.level.objectives || []).find((o) => o.zone === 'yard');
    if (!objective) return;
    const base = objective.pos;
    const y = base.y || 0;
    const spot = findWalkableNear(base, 12, null, { x: base.x, z: base.z, r: 6 });

    const group = new THREE.Group();
    group.position.set(spot.x, y, spot.z);
    group.rotation.y = Math.atan2(base.x - spot.x, base.z - spot.z);

    const pipe = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.42, 0.5), makeMaterial('steel_dark', 0x2b3237));
    pipe.position.y = 0.21;
    group.add(pipe);
    const wheel = new THREE.Mesh(new THREE.TorusGeometry(0.2, 0.035, 8, 18), makeMaterial('paint_yellow', 0xffc24a));
    wheel.position.set(0, 0.62, 0.05);
    group.add(wheel);
    const label = makeLabel('排水闸', '#8fd8ff');
    label.position.set(0, 1.35, 0);
    group.add(label);
    G.scene.add(group);

    S.sluice = { group, wheel, pos: new THREE.Vector3(spot.x, y, spot.z) };
    S.interactables.push({
      kind: 'sluice',
      zone: 'yard',
      pos: new THREE.Vector3(spot.x, y + 0.7, spot.z),
      radius: 2.6,
      label: '开闭排水闸 · 堆场',
      action: toggleFlood,
    });
  }

  function toggleFlood() {
    if (!S.flood.open) openFlood();
    else closeFlood();
  }

  function openFlood(quiet) {
    if (S.flood.open) return;
    S.flood.open = true;
    const zone = (G.level.zones || []).find((z) => z.name === 'yard');
    if (zone && !S.flood.plane) {
      try {
        const w = zone.max[0] - zone.min[0];
        const d = zone.max[1] - zone.min[1];
        const cx = (zone.min[0] + zone.max[0]) / 2;
        const cz = (zone.min[1] + zone.max[1]) / 2;
        const geo = new THREE.PlaneGeometry(w, d);
        const mat = new THREE.MeshPhysicalMaterial({
          color: 0x24566a,
          transparent: true,
          opacity: 0.5,
          roughness: 0.06,
          metalness: 0.45,
          envMapIntensity: 1.35,
          depthWrite: false,
        });
        const plane = new THREE.Mesh(geo, mat);
        plane.rotation.x = -Math.PI / 2;
        plane.position.set(cx, 0.12, cz);
        plane.renderOrder = 2;
        G.scene.add(plane);
        S.flood.plane = plane;
      } catch (err) { /* ignore */ }
    }
    const tuning = player() && player().tuning;
    if (tuning && !S.flood.orig) {
      S.flood.orig = { walk: tuning.walk, sprint: tuning.sprint, crouch: tuning.crouch };
    }
    setPower('yard', false, 'flood', { quiet: true });
    if (!quiet) {
      message('排水闸开启 — 积水漫过堆场，电力短路', 4.2);
      radio('积水正在漫过堆场。水面会放大脚步，也能短路设备。', 4);
      emitNoise(S.sluice ? S.sluice.pos : player().pos, 12, 'sluice', { ring: true });
      stimulus(2, 'flood', S.sluice && S.sluice.pos);
    }
    updateHud();
  }

  function closeFlood() {
    if (!S.flood.open) return;
    S.flood.open = false;
    if (S.flood.plane) {
      removeObject(S.flood.plane);
      S.flood.plane = null;
    }
    restoreFloodTuning();
    message('排水闸关闭 — 积水退去，电力仍需手动恢复', 3.6);
    updateHud();
  }

  function restoreFloodTuning() {
    const tuning = player() && player().tuning;
    if (tuning && S.flood.orig) {
      tuning.walk = S.flood.orig.walk;
      tuning.sprint = S.flood.orig.sprint;
      tuning.crouch = S.flood.orig.crouch;
    }
  }

  function updateFlood(dt) {
    if (!S.flood.open) {
      restoreFloodTuning();
      return;
    }
    const t = now();
    if (S.flood.plane) {
      S.flood.plane.position.y = 0.12 + Math.sin(t * 1.7) * 0.008;
      if (S.flood.plane.material) S.flood.plane.material.opacity = 0.58 + Math.sin(t * 2.3) * 0.045;
    }
    const p = player();
    const tuning = p && p.tuning;
    if (tuning && S.flood.orig && zoneAt(p.pos) === 'yard') {
      tuning.walk = S.flood.orig.walk * 0.7;
      tuning.sprint = S.flood.orig.sprint * 0.7;
      tuning.crouch = S.flood.orig.crouch * 0.8;
    } else {
      restoreFloodTuning();
    }
  }

  function resetFlood() {
    S.flood.open = false;
    if (S.flood.plane) {
      removeObject(S.flood.plane);
      S.flood.plane = null;
    }
    restoreFloodTuning();
    S.flood.orig = null;
  }

  /* ------------------------------------------------------------------- crane */

  function buildCrane() {
    const objective = (G.level.objectives || []).find((o) => o.zone === 'shed');
    if (!objective) return;
    const base = objective.pos;
    const floorY = base.y || 0;
    let drop = null;
    for (const cand of [{ x: base.x + 7, z: base.z }, { x: base.x - 7, z: base.z }, { x: base.x, z: base.z + 7 }, { x: base.x, z: base.z - 7 }]) {
      const spot = findWalkableNear(cand, 4, cand, null);
      if (dist2D(spot, base) > 5.2) { drop = spot; break; }
    }
    if (!drop) drop = findWalkableNear(base, 14, null, { x: base.x, z: base.z, r: 7 });
    let container = null;
    try {
      container = G.props.build('container20', { seed: 77, color: 'red' });
    } catch (err) {
      console.warn('[saltline] crane container build failed', err);
      return;
    }
    if (!container) return;
    container.position.set(drop.x, floorY + 6.2, drop.z);
    container.rotation.y = 0;
    G.scene.add(container);

    const cableMat = makeMaterial('steel_dark', 0x3b4247);
    const cable = new THREE.Mesh(new THREE.BoxGeometry(0.05, 6.2, 0.05), cableMat);
    cable.position.set(drop.x, floorY + 6.2 + 3.1, drop.z);
    G.scene.add(cable);

    const panelSpot = findWalkableNear(base, 7, null, { x: drop.x, z: drop.z, r: 3.2 });
    const panel = new THREE.Group();
    panel.position.set(panelSpot.x, floorY, panelSpot.z);
    const pbox = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.62, 0.22), makeMaterial('paint_yellow', 0xffc24a));
    pbox.position.y = 0.31;
    panel.add(pbox);
    const plight = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.05, 0.03), makeEmissive(0xffb347, 2.5));
    plight.position.set(0.1, 0.52, 0.13);
    panel.add(plight);
    const plabel = makeLabel('吊车控制', '#ffc977');
    plabel.position.set(0, 1.25, 0);
    panel.add(plabel);
    G.scene.add(panel);

    S.crane = {
      container,
      cable,
      panel,
      plight,
      drop,
      floorY,
      startY: floorY + 6.2,
      unlocked: false,
      used: false,
      falling: false,
      fallT: 0,
      collider: null,
      lastNoise: 0,
    };

    S.interactables.push({
      kind: 'crane',
      zone: 'shed',
      pos: new THREE.Vector3(panelSpot.x, floorY + 0.7, panelSpot.z),
      radius: 2.6,
      label: '吊车控制',
      action: useCrane,
    });
  }

  function useCrane() {
    const c = S.crane;
    if (!c || c.used || c.falling) return;
    if (!c.unlocked) {
      message('吊车未解锁 — 先切断物流中继', 3);
      return;
    }
    c.falling = true;
    c.fallT = 0;
    c.cable.visible = false;
    message('吊装集装箱释放', 2.4);
    warn('重物下坠 — 噪音', 2);
  }

  function updateCrane(dt) {
    const c = S.crane;
    if (!c || !c.falling) return;
    c.fallT += dt;
    const u = Math.min(1, c.fallT / 1.15);
    c.container.position.y = c.startY + (c.floorY - c.startY) * (u * u);
    if (u >= 1) {
      c.falling = false;
      c.used = true;
      const p = c.container.position;
      try {
        c.collider = G.physics.addBox(
          [p.x - 3.1, c.floorY, p.z - 1.25],
          [p.x + 3.1, c.floorY + 2.6, p.z + 1.25],
          { surface: 'metal', tag: 'sys-crane-container' }
        );
      } catch (e) { /* ignore */ }
      emitNoise(new THREE.Vector3(p.x, c.floorY, p.z), 44, 'crane', { ring: true });
      stimulus(3.2, 'crane', new THREE.Vector3(p.x, c.floorY, p.z));
      if (player() && dist3D(player().pos, p) < 16) {
        safeCall(player(), 'addShake', [0.35]);
      }
      warn('集装箱落地 — 全港都听到了', 2.8);
    } else if (c.fallT - (c.lastNoise || 0) > 0.25) {
      c.lastNoise = c.fallT;
      emitNoise(c.container.position, 18, 'crane-fall', { ring: false });
    }
  }

  function resetCrane() {
    const c = S.crane;
    if (!c) return;
    if (c.collider) {
      try { G.physics.removeBox(c.collider); } catch (e) { /* ignore */ }
      c.collider = null;
    }
    c.container.position.set(c.drop.x, c.startY, c.drop.z);
    c.cable.visible = true;
    c.cable.position.set(c.drop.x, c.startY + 3.1, c.drop.z);
    c.used = false;
    c.unlocked = false;
    if (c.plight && c.plight.material) c.plight.material.color.setHex(0xffb347);
    c.falling = false;
    c.fallT = 0;
    c.lastNoise = 0;
  }

  /* ------------------------------------------------------------------ relays */

  function nearestRelay(maxDist) {
    const list = (G.game && G.game.run && G.game.run.relays) || [];
    let best = null;
    for (const r of list) {
      if (!r || r.cut || !r.o) continue;
      const d = dist2D(player().pos, r.o.pos);
      if (d <= maxDist && (!best || d < best.d)) best = { relay: r, d };
    }
    return best;
  }

  function beginOverload() {
    if (!isPlaying()) return false;
    if (S.interlock > 0) {
      message('网络重同步中 — 无法切断中继', 2.4);
      return false;
    }
    if (S.overload || S.hack) return false;
    const near = nearestRelay(3.3);
    if (!near) return false;
    const r = near.relay;
    const zone = (r.o && r.o.zone) || zoneAt(r.o.pos);
    S.overload = { relay: r, t: 0, dur: 2.2, zone };
    message('过载序列开始 — 保持在中继旁', 2.6);
    updateHud();
    return true;
  }

  function tickOverload(dt) {
    const o = S.overload;
    if (!o) return;
    if (!isPlaying() || !player() || o.relay.cut || S.interlock > 0 || dist2D(player().pos, o.relay.o.pos) > 4.5) {
      S.overload = null;
      message('过载中断 — 离开中继或网络锁定', 2.4);
      updateHud();
      return;
    }
    o.t += dt;
    if (o.t >= o.dur) {
      const relay = o.relay;
      const zone = o.zone;
      S.overload = null;
      completeOverload(relay, zone);
    }
  }

  function completeOverload(r, zone) {
    S.overloadingId = r.id;
    try {
      if (typeof window.__SL_CUT === 'function') window.__SL_CUT(r);
    } finally {
      S.overloadingId = null;
    }
    if (S.zones[zone]) {
      setPower(zone, false, 'overload', { quiet: false });
    }
    emitNoise(r.o.pos, CFG.noise.overload, 'overload', { ring: true });
    stimulus(5, 'overload', r.o.pos);
    if (player() && dist3D(player().pos, r.o.pos) < 20) safeCall(player(), 'addShake', [0.4]);
    warn('中继过载 — 位置暴露', 2.8);
    radio('中继过载。局部断电，但全港都听到了。', 3.6);
    updateHud();
  }

  function onRelayCut(p) {
    const id = p && p.id;
    if (!id) return;
    const list = (G.game && G.game.run && G.game.run.relays) || [];
    const relay = list.find((r) => r.id === id);
    const pos = relay && relay.o ? relay.o.pos : null;
    const zone = (relay && relay.o && relay.o.zone) || (pos ? zoneAt(pos) : 'yard');

    if (S.overloadingId !== id && S.hackingId !== id) {
      emitNoise(pos, CFG.noise.relay, 'relay', { ring: false });
      stimulus(3, 'relay', pos);
    }

    if (id === 'relay_a') {
      setPower('yard', false, 'relay', { quiet: true });
      if (!S.zones.shed.power) scheduleBackup();
      message('堆场电网失压 — 备用电源计时开始', 4);
    } else if (id === 'relay_b') {
      if (S.crane) {
        S.crane.unlocked = true;
        if (S.crane.plight && S.crane.plight.material) S.crane.plight.material.color.setHex(0x6bff9c);
      }
      message('物流中继已切断 — 吊车控制解锁', 4);
      radio('物流已断。仓库吊车现在听你的。', 3.2);
    } else if (id === 'relay_c') {
      S.commsDown = true;
      S.lockdown = true;
      window.__SL_COMMS_DOWN = true;
      S.alert.score = Math.max(S.alert.score, 16);
      updateAlertLevel();
      radio('通信中继已切断。增援中断，但全港进入封锁。', 4.2);
      warn('全港封锁', 3);
      message('通信中断 — 敌人不再获得增援', 4);
      for (let i = 0; i < 2; i++) {
        const entry = CFG.entryPoints.quay[i % CFG.entryPoints.quay.length];
        const spot = findWalkableNear(entry, 6, null, null);
        const e = spawnAt('hound', spot, pos);
        if (e) {
          e.lastKnown.copy(pos || player().pos);
          e.mode = 'investigate';
          e.modeT = 14;
        }
      }
    }
    const total = list.length;
    const cutCount = G.game && G.game.run ? G.game.run.cut : total;
    if (cutCount < total) S.interlock = 15;
    updateHud();
  }

  function debugCut(id) {
    const list = (G.game && G.game.run && G.game.run.relays) || [];
    const relay = list.find((r) => r.id === id);
    if (!relay || relay.cut) return false;
    if (typeof window.__SL_CUT !== 'function') return false;
    window.__SL_CUT(relay);
    return true;
  }

  /* ---------------------------------------------------------------- director */

  function stimulus(amount, reason, pos) {
    if (!S) return;
    S.alert.score = Math.min(20, S.alert.score + (amount || 0));
    S.alert.lastStimulus = now();
    if (pos && pos.x !== undefined) {
      S.alert.lastPos = { x: pos.x, y: pos.y || 0, z: pos.z };
    }
    updateAlertLevel();
  }

  function updateAlertLevel() {
    const score = S.alert.score;
    let level = S.lockdown ? 3 : score >= CFG.alertThresholds[2] ? 3 : score >= CFG.alertThresholds[1] ? 2 : score >= CFG.alertThresholds[0] ? 1 : 0;
    if (level === S.alert.level) return;
    const prev = S.alert.level;
    S.alert.level = level;
    S.alert.responses = 0;
    S.alert.spawnT = level > 0 ? 1.5 : 99;

    if (level > prev) {
      if (level === 1) radio('全港进入警觉。巡逻队开始检查异常。', 3.4);
      else if (level === 2) radio('搜索队已出动。保持隐蔽。', 3.4);
      else if (level === 3) {
        radio('全港封锁。所有单位进入战斗状态。', 3.6);
        warn('全港封锁', 3);
      }
      const target = S.alert.lastPos || (player() && player().pos);
      if (target) {
        try { G.enemies.alert(new THREE.Vector3(target.x, target.y || 0, target.z), 34); } catch (e) { /* ignore */ }
      }
    } else if (!S.lockdown) {
      message('威胁等级下降', 2.5);
    }
    updateHud();
  }

  function tickDirector(dt) {
    const a = S.alert;
    tickBackup();

    if (!S.lockdown && now() - a.lastStimulus > CFG.alertDecayAfter) {
      a.score = Math.max(0, a.score - CFG.alertDecayRate * dt);
      updateAlertLevel();
    }

    if (!isPlaying()) return;
    if (S.commsDown || S.lockdown || (G.game.run && G.game.run.allCut)) return;
    if (a.level <= 0) return;

    a.spawnT -= dt;
    if (a.spawnT > 0) return;
    a.spawnT = CFG.spawnDelay[a.level] || 14;

    const alive = G.enemies && typeof G.enemies.aliveCount === 'function' ? G.enemies.aliveCount() : 0;
    if (alive >= CFG.maxAlive) return;
    if (a.responses >= (CFG.budgets[a.level] || 0)) return;
    spawnReinforcement('alert');
  }

  function spawnReinforcement(reason) {
    if (!S || !G.enemies) return null;
    if (S.commsDown || S.lockdown) return null;
    const a = S.alert;
    if ((G.game.run && G.game.run.allCut)) return null;
    const alive = typeof G.enemies.aliveCount === 'function' ? G.enemies.aliveCount() : 0;
    if (alive >= CFG.maxAlive) return null;
    if (reason !== 'debug' && a.responses >= (CFG.budgets[a.level] || 0)) return null;

    const targetZone = zoneAt((a.lastPos || (player() && player().pos) || { x: 0, z: 0 }));
    const zonesToTry = [targetZone, ...CFG.zoneOrder];
    const type = a.level >= 3 ? (Math.random() < 0.45 ? 'gull' : 'hound') : a.level >= 2 && Math.random() < 0.3 ? 'gull' : 'hound';
    const p = player();

    for (const z of zonesToTry) {
      const entries = CFG.entryPoints[z] || [];
      for (const entry of entries) {
        const spot = findWalkableNear(entry, 6, null, null);
        const v = new THREE.Vector3(spot.x, 0, spot.z);
        if (p && dist2D(p.pos, v) < 20) continue;
        let enemy = spawnAt(type, spot, a.lastPos || (p && p.pos));
        if (!enemy) enemy = spawnAt(type === 'hound' ? 'gull' : 'hound', spot, a.lastPos || (p && p.pos));
        if (enemy) {
          a.responses++;
          warn('增援 — ' + CFG.zoneName[z], 2.4);
          return enemy;
        }
      }
    }
    return null;
  }

  function spawnAt(type, spot, targetPos) {
    try {
      if (!spot || !Number.isFinite(spot.x) || !Number.isFinite(spot.z)) return null;
      const pos = new THREE.Vector3(spot.x, type === 'gull' ? 8 + Math.random() * 2 : 0, spot.z);
      const options = type === 'gull' ? { state: 'patrol' } : { state: 'patrol' };
      const enemy = G.enemies.spawn(type, pos, options);
      if (!enemy) return null;
      if (targetPos) {
        enemy.lastKnown.copy(targetPos);
        enemy.mode = 'investigate';
        enemy.modeT = 12 + Math.random() * 4;
        enemy.seeT = Math.max(enemy.seeT || 0, 0.2);
      }
      ensureEnemyLight(enemy);
      return enemy;
    } catch (err) {
      console.warn('[saltline] spawn failed', err);
      return null;
    }
  }

  /* ------------------------------------------------------------------- noise */

  function emitNoise(pos, radius, source, opts) {
    if (!S || !pos || !radius) return;
    let r = radius;
    if (inShed(pos)) r *= CFG.noise.indoor;
    else r *= CFG.noise.outdoor;

    const list = (G.enemies && G.enemies.list) || [];
    for (const e of list) {
      if (!e || !e.alive || e.passive) continue;
      if (e.type !== 'hound') continue;
      if (e.mode === 'engage') continue;
      const d = dist2D(e.pos, pos);
      if (d > r) continue;
      e.lastKnown.copy(pos);
      e.lastKnown.y = Math.max(0, (pos.y || 0) - 1.4);
      e.mode = 'investigate';
      e.modeT = Math.max(e.modeT || 0, 7 + Math.random() * 4);
      e.seeT = Math.max(e.seeT || 0, 0.25);
      e.senseT = 0;
    }

    if (opts && opts.ring) addRing(pos, source === 'decoy' ? 0x8fd8ff : 0xffb347, r);
  }

  function addRing(pos, color, maxScale) {
    try {
      const geo = new THREE.RingGeometry(0.4, 0.55, 32);
      const mat = new THREE.MeshBasicMaterial({
        color: color || 0xffb347,
        transparent: true,
        opacity: 0.55,
        depthWrite: false,
        side: THREE.DoubleSide,
        blending: THREE.AdditiveBlending,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.rotation.x = -Math.PI / 2;
      mesh.position.set(pos.x, (pos.y || 0) + 0.04, pos.z);
      G.scene.add(mesh);
      S.rings.push({ mesh, t: 0, dur: 0.9, max: Math.max(3, Math.min(46, maxScale || 12)) });
    } catch (e) { /* ignore */ }
  }

  function updateRings(dt) {
    for (let i = S.rings.length - 1; i >= 0; i--) {
      const r = S.rings[i];
      r.t += dt;
      const u = r.t / r.dur;
      if (u >= 1) {
        removeObject(r.mesh);
        S.rings.splice(i, 1);
        continue;
      }
      const s = 1 + u * r.max;
      r.mesh.scale.set(s, s, s);
      r.mesh.material.opacity = 0.55 * (1 - u) * (1 - u);
    }
  }

  /* ------------------------------------------------------------------ decoys */

  function throwDecoy() {
    if (!S || !isPlaying() || S.decoyCd > 0) return false;
    const p = player();
    if (!p) return false;
    const dir = new THREE.Vector3();
    G.camera.getWorldDirection(dir);
    const origin = (p.eye || p.pos).clone();
    let hit = null;
    try {
      hit = G.physics.raycast(origin, dir, 18);
    } catch (e) { /* ignore */ }
    let target;
    if (hit && hit.point && hit.dist < 18) {
      target = hit.point.clone();
    } else {
      target = origin.clone().addScaledVector(dir, 12);
    }
    if (target.y < origin.y - 8) target.y = origin.y - 2;
    try {
      const down = G.physics.raycast(new THREE.Vector3(target.x, target.y + 3, target.z), new THREE.Vector3(0, -1, 0), 25);
      if (down && down.point) target.y = down.point.y + 0.06;
    } catch (e) { /* ignore */ }

    let mesh;
    try {
      const geo = new THREE.CylinderGeometry(0.055, 0.07, 0.16, 8);
      const mat = new THREE.MeshBasicMaterial({ color: 0x8fd8ff, toneMapped: false });
      mesh = new THREE.Mesh(geo, mat);
      mesh.position.copy(origin).addScaledVector(dir, 0.45);
      G.scene.add(mesh);
    } catch (e) {
      return false;
    }

    S.decoyCd = CFG.decoyCooldown;
    S.decoys.push({
      mesh,
      start: mesh.position.clone(),
      target,
      t: 0,
      dur: 0.55,
      landed: false,
      pulse: 0,
      life: 4.2,
    });
    return true;
  }

  function updateDecoys(dt) {
    if (S.decoyCd > 0) S.decoyCd = Math.max(0, S.decoyCd - dt);
    for (let i = S.decoys.length - 1; i >= 0; i--) {
      const d = S.decoys[i];
      d.t += dt;
      d.life -= dt;
      if (!d.landed) {
        const u = Math.min(1, d.t / d.dur);
        d.mesh.position.lerpVectors(d.start, d.target, u);
        d.mesh.position.y += Math.sin(u * Math.PI) * 1.1;
        if (u >= 1) {
          d.landed = true;
          d.mesh.position.copy(d.target);
        }
      } else {
        d.pulse -= dt;
        if (d.pulse <= 0) {
          d.pulse = 0.48;
          emitNoise(d.target, CFG.noise.decoy, 'decoy', { ring: true });
          stimulus(0.55, 'decoy', d.target);
        }
        const blink = 0.7 + 0.3 * Math.sin(d.t * 18);
        if (d.mesh.material) d.mesh.material.color.setRGB(0.55 * blink, 0.85 * blink, 1);
      }
      if (d.life <= 0) {
        removeObject(d.mesh);
        S.decoys.splice(i, 1);
      }
    }
  }

  function removeObject(obj) {
    if (!obj) return;
    try {
      if (obj.parent) obj.parent.remove(obj);
      if (obj.geometry) obj.geometry.dispose();
      if (obj.material) {
        if (obj.material.map) obj.material.map.dispose();
        obj.material.dispose();
      }
    } catch (e) { /* ignore */ }
  }

  /* --------------------------------------------------------------- footsteps */

  function updateFootsteps(dt) {
    const p = player();
    if (!p || p.alive === false || !p.onGround) return;
    if (p.crouching) return;
    const speed = p.speed || 0;
    if (speed < 0.45) return;
    const interval = p.sprinting ? 0.32 : 0.55;
    if (now() - S.lastFoot < interval) return;
    S.lastFoot = now();
    let radius = p.sprinting ? CFG.noise.sprint : CFG.noise.walk;
    if (S.flood.open && zoneAt(p.pos) === 'yard') radius *= 1.45;
    emitNoise(p.pos, radius, 'step', { ring: false });
  }

  /* ---------------------------------------------------------------- takedown */

  function findTakedownTarget() {
    if (!S || !isPlaying()) return null;
    const p = player();
    if (!p) return null;
    const list = (G.enemies && G.enemies.list) || [];
    let best = null;
    for (const e of list) {
      if (!e || !e.alive || e.passive || e.type !== 'hound') continue;
      if (e.mode === 'engage') continue;
      const d = dist2D(p.pos, e.pos);
      if (d > 2.4 || Math.abs((e.pos.y || 0) - p.pos.y) > 1.8) continue;
      const f = e.fwd || new THREE.Vector3(Math.sin(e.yaw || 0), 0, Math.cos(e.yaw || 0));
      const relX = p.pos.x - e.pos.x;
      const relZ = p.pos.z - e.pos.z;
      const behind = relX * f.x + relZ * f.z;
      if (behind > -0.1) continue;
      if (!best || d < best.d) best = { enemy: e, d };
    }
    return best ? best.enemy : null;
  }

  function tryTakedown() {
    if (!S || !isPlaying()) return false;
    const p = player();
    if (!p) return false;
    const e = findTakedownTarget();
    if (!e) return false;
    const dir = new THREE.Vector3(p.pos.x - e.pos.x, 0, p.pos.z - e.pos.z).normalize();
    try {
      e.damage(999, p.pos, dir, 'body');
    } catch (err) {
      console.warn('[saltline] takedown failed', err);
      return false;
    }
    S.silentKills++;
    message('猎犬已静默处理', 2.4);
    scheduleCheck(e.pos);
    return true;
  }

  function scheduleCheck(pos) {
    if (!pos || S.commsDown) return;
    S.checks.push({ at: now() + CFG.checkInDelay, pos: { x: pos.x, y: pos.y || 0, z: pos.z } });
  }

  function updateChecks(dt) {
    if (S.commsDown) {
      S.checks.length = 0;
      return;
    }
    for (let i = S.checks.length - 1; i >= 0; i--) {
      const c = S.checks[i];
      if (now() < c.at) continue;
      S.checks.splice(i, 1);
      radio('巡逻单位失联。检查队前往最后位置。', 3.4);
      stimulus(2.2, 'check-in', c.pos);
      const p = player();
      if (!p) break;
      const zone = zoneAt(c.pos);
      const entries = CFG.entryPoints[zone] || CFG.entryPoints.yard;
      let spawned = null;
      for (const entry of entries) {
        const spot = findWalkableNear(entry, 6, null, null);
        if (dist2D(spot, p.pos) < 16) continue;
        spawned = spawnAt('hound', spot, c.pos);
        if (spawned) break;
      }
      if (spawned) {
        spawned.lastKnown.set(c.pos.x, c.pos.y || 0, c.pos.z);
        spawned.mode = 'investigate';
        spawned.modeT = 16;
      }
      break;
    }
  }

  /* ---------------------------------------------------------------- status led */

  const LED_GEO = () => new THREE.SphereGeometry(0.055, 8, 6);

  function ensureEnemyLight(e) {
    if (!e || !e.rig || !e.rig.group || e.__sysLight) return;
    try {
      const mat = new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false, depthWrite: false });
      const mesh = new THREE.Mesh(new THREE.SphereGeometry(0.05, 8, 6), mat);
      mesh.position.set(0, e.type === 'gull' ? 0.95 : 1.45, 0);
      e.rig.group.add(mesh);
      e.__sysLight = mesh;
    } catch (err) { /* ignore */ }
  }

  function updateStatusLights(dt) {
    if (now() - S.lastLight < 0.12) return;
    S.lastLight = now();
    const list = (G.enemies && G.enemies.list) || [];
    for (const e of list) {
      if (!e || !e.alive) {
        if (e && e.__sysLight) e.__sysLight.visible = false;
        continue;
      }
      ensureEnemyLight(e);
      const l = e.__sysLight;
      if (!l) continue;
      l.visible = true;
      const color = e.mode === 'engage' ? 0xff4a3d : e.mode === 'search' ? 0xff8a3d : e.mode === 'investigate' ? 0xffc977 : 0xffffff;
      if (l.material && l.material.color) l.material.color.setHex(color);
    }
  }

  /* -------------------------------------------------------------- evacuation */

  function startEvacuation() {
    if (!S || S.failed || S.evac.active) return;
    const total = S.lockdown ? 90 : 120;
    S.evac.active = true;
    S.evac.total = total;
    S.evac.remaining = total;
    radio('撤离窗口已开启。船在码头南端等你。', 4.2);
    warn('撤离窗口 — ' + total + ' 秒', 3);
    updateHud();
  }

  function tickInterlock(dt) {
    if (S.interlock <= 0) return;
    S.interlock = Math.max(0, S.interlock - dt);
    if (S.interlock === 0) message('网络重同步完成', 2.2);
  }

  function tickEvacuation(dt) {
    if (!S.evac.active || S.failed) return;
    S.evac.remaining -= dt;
    if (S.evac.remaining <= 0) {
      S.evac.remaining = 0;
      S.evac.active = false;
      failEvacuation();
    }
  }

  function failEvacuation() {
    radio('撤离船已离港。任务失败。', 3.6);
    showFailure('evac');
  }

  function showFailure(kind) {
    if (!S || S.failed) return;
    S.failed = true;
    S.failKind = kind;
    S.evac.active = false;
    const box = S.fail;
    if (box) {
      box.title.textContent = kind === 'capture' ? '突击队员被捕获' : '撤离窗口关闭';
      box.sub.textContent = kind === 'capture' ? '港务主控把你拖进了黑暗。' : '船已经离开泊位。';
      box.reason.textContent = kind === 'capture' ? '在封锁状态下被猎犬近身击倒。' : '三座中继已断，但你没有在窗口内登船。';
      box.root.classList.add('on');
      try { box.btn.focus(); } catch (e) { /* ignore */ }
    }
    if (G.game && G.game.state === 'playing') {
      safeCall(G.game, 'pause');
    }
    safeCall(G.game && G.game.menus, 'show', ['none']);
    safeCall(G.hud, 'show', [false]);
    safeCall(G.hud, 'setPrompt', [null]);
    if (S.hud && S.hud.root) S.hud.root.classList.remove('on');
    safeCall(G.input, 'setGameplay', [false]);
    safeCall(G.input, 'exitLock');
    safeCall(G.audio, 'setPaused', [true]);
    updateHud();
  }

  function hideFailure() {
    if (S && S.fail) S.fail.root.classList.remove('on');
  }

  function retryFailure() {
    if (!S || !S.failed) return;
    S.failed = false;
    S.failKind = null;
    hideFailure();
    S.keepOnNextStart = true;
    if (G.game && typeof G.game.start === 'function') G.game.start({ skipIntro: true });
  }

  function updateFailureState() {
    if (!S || S.failed) return;
    if (S.capturePending && G.game && G.game.state === 'dead') {
      S.capturePending = false;
      showFailure('capture');
    }
  }

  function fmtClock(sec) {
    const t = Math.max(0, Math.ceil(sec));
    return String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0');
  }

  function updateCombatRegen() {
    const p = player();
    if (!p) return;
    const list = (G.enemies && G.enemies.list) || [];
    const engaged = list.some((e) => e && e.alive && e.mode === 'engage' && dist2D(e.pos, p.pos) < 35);
    const lockdownClose = S.lockdown && list.some((e) => e && e.alive && dist2D(e.pos, p.pos) < 30);
    const hurt = now() - S.lastHitAt < 6;
    const inCombat = hurt || engaged || lockdownClose;
    if (inCombat && Number.isFinite(S.lastHealth) && p.health > S.lastHealth) {
      p.health = S.lastHealth;
    }
    S.lastHealth = p.health;
    window.__SL_IN_COMBAT = inCombat;
  }

  /* ------------------------------------------------------------------- hud */

  function bindTouch(el, fn) {
    if (!el) return;
    el.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      fn();
    }, { passive: false });
    el.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); }, { passive: false });
  }

  function buildHud() {
    const ui = document.getElementById('ui');
    if (!ui) return;
    const root = document.createElement('div');
    root.id = 'sys-hud';
    root.innerHTML =
      '<div class="sys-alert">' +
        '<div class="sys-alert-k">全港警戒</div>' +
        '<div class="sys-pips"><i></i><i></i><i></i><i></i></div>' +
        '<div class="sys-alert-l">平静</div>' +
      '</div>' +
      '<div class="sys-power">' +
        '<div class="sys-power-k">区域电力</div>' +
        '<div class="sys-zone" data-z="yard"><i></i><span>堆场</span><b>在线</b></div>' +
        '<div class="sys-zone" data-z="shed"><i></i><span>仓库</span><b>在线</b></div>' +
        '<div class="sys-zone" data-z="quay"><i></i><span>码头</span><b>在线</b></div>' +
      '</div>' +
      '<div class="sys-tool"><span class="sys-key">G</span><span>噪音诱饵</span><b>就绪</b></div>' +
      '<div class="sys-evac"><span>撤离窗口</span><b>--:--</b></div>' +
      '<div class="sys-hint"></div>' +
      '<div class="sys-prompt"><span class="sys-key">E</span><span class="sys-prompt-t"></span></div>' +
      '<button class="sys-tbtn sys-t-decoy" aria-label="噪音诱饵">诱饵</button>' +
      '<button class="sys-tbtn sys-t-exec" aria-label="静默处理">处决</button>' +
      '<button class="sys-tbtn sys-t-overload" aria-label="过载中继">过载</button>';
    ui.appendChild(root);
    const fail = document.createElement('div');
    fail.id = 'sys-fail';
    fail.innerHTML = '<div class="sys-fail-card">' +
      '<div class="sys-fail-k">任务失败</div>' +
      '<h2 class="sys-fail-title">撤离窗口关闭</h2>' +
      '<p class="sys-fail-sub">船已经离开泊位。</p>' +
      '<p class="sys-fail-r">三座中继已断，但你没有在窗口内登船。</p>' +
      '<button class="sys-fail-btn" type="button">重试</button>' +
    '</div>';
    ui.appendChild(fail);
    S.fail = {
      root: fail,
      title: fail.querySelector('.sys-fail-title'),
      sub: fail.querySelector('.sys-fail-sub'),
      reason: fail.querySelector('.sys-fail-r'),
      btn: fail.querySelector('.sys-fail-btn'),
    };
    bindTouch(S.fail.btn, retryFailure);
    S.fail.btn.addEventListener('click', (e) => { e.preventDefault(); retryFailure(); });

    S.hud = {
      root,
      alert: root.querySelector('.sys-alert'),
      pips: Array.from(root.querySelectorAll('.sys-pips i')),
      alertLabel: root.querySelector('.sys-alert-l'),
      zones: {
        yard: root.querySelector('.sys-zone[data-z="yard"]'),
        shed: root.querySelector('.sys-zone[data-z="shed"]'),
        quay: root.querySelector('.sys-zone[data-z="quay"]'),
      },
      tool: root.querySelector('.sys-tool'),
      toolState: root.querySelector('.sys-tool b'),
      hint: root.querySelector('.sys-hint'),
      prompt: root.querySelector('.sys-prompt'),
      promptKey: root.querySelector('.sys-prompt .sys-key'),
      promptText: root.querySelector('.sys-prompt-t'),
      evac: root.querySelector('.sys-evac'),
      evacTime: root.querySelector('.sys-evac b'),
      touch: {
        decoy: root.querySelector('.sys-t-decoy'),
        exec: root.querySelector('.sys-t-exec'),
        overload: root.querySelector('.sys-t-overload'),
      },
    };
    bindTouch(S.hud.touch.decoy, throwDecoy);
    bindTouch(S.hud.touch.exec, tryTakedown);
    bindTouch(S.hud.touch.overload, beginOverload);
  }

  function updateHud() {
    if (!S || !S.hud) return;
    const h = S.hud;
    const playing = isPlaying();
    h.root.classList.toggle('on', playing);
    if (!playing) {
      h.prompt.classList.remove('on');
      h.hint.classList.remove('on');
      if (h.evac) h.evac.classList.remove('on');
      if (h.touch) for (const k in h.touch) h.touch[k] && h.touch[k].classList.remove('show');
      return;
    }
    const touchOn = !!(G.input && G.input.touch);
    h.root.classList.toggle('touch', touchOn);
    if (h.evac) {
      const evacOn = S.evac.active && !S.failed;
      h.evac.classList.toggle('on', evacOn);
      h.evac.classList.toggle('crit', evacOn && S.evac.remaining <= 30);
      if (evacOn && h.evacTime) h.evacTime.textContent = fmtClock(S.evac.remaining);
    }
    if (h.touch) {
      h.touch.decoy.classList.toggle('show', touchOn);
      h.touch.overload.classList.toggle('show', touchOn && !!nearestRelay(3.3));
      h.touch.exec.classList.toggle('show', touchOn && !!findTakedownTarget());
    }

    const level = S.alert.level;
    h.alert.classList.toggle('l3', level >= 3);
    h.alertLabel.textContent = CFG.alertNames[level];
    for (let i = 0; i < h.pips.length; i++) {
      h.pips[i].classList.toggle('on', i < level);
      h.pips[i].classList.toggle('crit', level >= 3 && i < level);
    }

    for (const z of CFG.zoneOrder) {
      const row = h.zones[z];
      if (!row) continue;
      const on = S.zones[z].power;
      row.classList.toggle('off', !on);
      const b = row.querySelector('b');
      if (b) {
        let text = on ? '在线' : '断电';
        if (!on && z === 'shed' && S.backupAt > 0) {
          text = '断电 · 备用 ' + Math.max(0, Math.ceil(S.backupAt - now())) + 's';
        } else if (z === 'yard' && S.flood.open) {
          text = on ? '积水 · 在线' : '积水';
        }
        b.textContent = text;
      }
    }

    const ready = S.decoyCd <= 0;
    h.tool.classList.toggle('cool', !ready);
    if (h.toolState) h.toolState.textContent = ready ? '就绪' : S.decoyCd.toFixed(1) + 's';

    updatePrompt();
  }

  function bestInteractable() {
    const p = player();
    if (!p) return null;
    const forward = p.forward || new THREE.Vector3(0, 0, -1);
    let best = null;
    for (const it of S.interactables) {
      const d = dist3D(p.pos, it.pos);
      if (d > it.radius) continue;
      if (Math.abs((it.pos.y || 0) - (p.pos.y || 0)) > 2.8) continue;
      const dx = it.pos.x - p.pos.x;
      const dz = it.pos.z - p.pos.z;
      const len = Math.hypot(dx, dz) || 1;
      const dot = (dx / len) * forward.x + (dz / len) * forward.z;
      if (dot < 0.08) continue;
      if (!best || d < best.d) best = { it, d };
    }
    return best;
  }

  function updatePrompt() {
    const h = S.hud;
    if (!h) return;
    const near = nearestRelay(3.3);
    const relayPrompt = document.querySelector('.h-prompt.on');
    let showHint = false;

    if (S.interlock > 0) {
      h.hint.textContent = '网络重同步 — ' + Math.ceil(S.interlock) + 's';
      h.hint.classList.add('warn');
      showHint = true;
    } else if (S.overload) {
      h.hint.textContent = '过载中 — ' + Math.max(0, S.overload.dur - S.overload.t).toFixed(1) + 's';
      h.hint.classList.remove('warn');
      showHint = true;
    } else if (S.hack) {
      h.hint.textContent = '骇入中 — ' + Math.max(0, S.hack.dur - S.hack.t).toFixed(1) + 's';
      h.hint.classList.remove('warn');
      showHint = true;
    } else if (near) {
      h.hint.textContent = 'Q 过载 — 需持续 2.2 秒';
      h.hint.classList.remove('warn');
      showHint = true;
    } else {
      h.hint.classList.remove('on');
      h.hint.classList.remove('warn');
    }

    const best = bestInteractable();
    if (best && !(relayPrompt && best.it.kind !== 'breaker')) {
      h.promptKey.textContent = G.input && G.input.touch ? '使用' : 'E';
      h.promptText.textContent = best.it.label;
      h.prompt.classList.add('on');
    } else {
      h.prompt.classList.remove('on');
    }

    if (showHint) h.hint.classList.add('on');
  }

  /* ---------------------------------------------------------------- interaction */

  function handleInteraction() {
    if (!isPlaying()) return;
    const best = bestInteractable();
    if (!best) return;
    const pressed = G.input && typeof G.input.pressed === 'function' && G.input.pressed('interact');
    if (!pressed) return;
    const it = best.it;
    if (it.kind === 'breaker') {
      // debounce: input.pressed is edge-based, so one call is enough
      it.action();
    } else if (it.kind === 'crane') {
      it.action();
    }
  }

  /* --------------------------------------------------------------- per frame */

  function update(dt) {
    if (!G || !S) return;
    S.t += dt;
    const state = G.game.state;
    if (state === 'playing') {
      S.started = true;
      if (!S.tutorialShown) {
        S.tutorialShown = true;
        message('E 互动 · Q 过载中继 · G 噪音诱饵 · 背后 F 静默处理', 5);
        setTimeout(() => { if (isPlaying()) radio('断电可压制海鸥的视觉，但猎犬会转向听觉。维护终端需要电力。', 5.5); }, 6500);
      }
      updateFlood(dt);
      updateTerminals();
      tickInterlock(dt);
      tickOverload(dt);
      tickHack(dt);
      tickEvacuation(dt);
      updateCombatRegen();
      if (S.retrySpawns > 0) {
        S.retrySpawnT -= dt;
        if (S.retrySpawnT <= 0) {
          S.retrySpawns--;
          S.retrySpawnT = 2.5;
          spawnReinforcement('debug');
        }
      }
      if (G.input && typeof G.input.pressed === 'function' && G.input.pressed('melee')) tryTakedown();
      tickDirector(dt);
      updateFootsteps(dt);
      updateCrane(dt);
      updateChecks(dt);
      handleInteraction();
    }
    updateDecoys(dt);
    updateRings(dt);
    updateStatusLights(dt);
    updateExposure(dt);
    updateFailureState();
    if (now() - S.lastHud > 0.2) {
      S.lastHud = now();
      updateHud();
    }
  }

  function updateExposure(dt) {
    if (!G.render || typeof G.render.exposure !== 'number') return;
    let target = S.baseExposure;
    if (isPlaying()) {
      const z = zoneAt(player() && player().pos);
      if (z !== 'gate' && S.zones[z] && S.zones[z].power === false) target = S.baseExposure * 0.58;
    }
    S.exposure += (target - S.exposure) * Math.min(1, dt * 2.4);
    G.render.exposure = S.exposure;
  }

  /* ------------------------------------------------------------------- input */

  function onKeyDown(e) {
    if (!G || !S || !isPlaying()) return;
    const tag = e.target && e.target.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.repeat) return;
    if (e.code === 'KeyQ') {
      if (beginOverload()) e.preventDefault();
    } else if (e.code === 'KeyG') {
      if (throwDecoy()) e.preventDefault();
    } else if (e.code === 'KeyF') {
      // Takedowns are opportunistic: if the player is behind a Hound, take it.
      tryTakedown();
    }
  }

  window.addEventListener('keydown', onKeyDown);

  /* ------------------------------------------------------------- entry point */

  CFG.entryPoints = {
    yard: [[-30, 6], [-30, -6], [14, 28], [-22, 29]],
    shed: [[-22, -12], [-22, -27], [14, -12], [14, -27]],
    quay: [[18, -27], [38, 20], [22, 27], [39, -25]],
  };

  waitForGame();
})();
