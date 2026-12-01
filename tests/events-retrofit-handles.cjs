'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');
const {
  parseArgs,
  median,
  linearSlope,
  sleep,
  startSampler,
  startFixture,
  startV063Fixture,
  McpClient,
} = require('./events-retrofit-common.cjs');

const PRIV_LIMIT_BYTES = 8 * 1024 * 1024; // 8 MiB = 8,388,608 bytes
const THR_LIMIT = 2;
const HANDLE_BAND = 5;

function sha256File(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(filePath));
  return h.digest('hex').toUpperCase();
}

function stripTiming(obj) {
  if (Array.isArray(obj)) return obj.map(stripTiming);
  if (obj && typeof obj === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'elapsed_ms' || k === 'preload_ms') continue;
      out[k] = stripTiming(v);
    }
    return out;
  }
  return obj;
}

function stripSnapshotHeaderTiming(text) {
  return text
    .replace(/elapsed_ms=\d+/g, 'elapsed_ms=<TIMING>')
    .replace(/ max_depth=-?\d+/g, '');
}

function checkIdentity(sample, expectedIdentity) {
  if (!expectedIdentity) return true;
  return (
    sample.pid === expectedIdentity.pid &&
    sample.processStartTime === expectedIdentity.processStartTime
  );
}

async function collectCooldownSamples(sampler, pid, expectedIdentity, sampleCount, sampleMs, t0) {
  const samples = [];
  let dropped = false;
  let identityOk = true;
  for (let s = 1; s <= sampleCount; s++) {
    const target = t0 + s * sampleMs;
    const wait = target - Date.now();
    if (wait > 0) await sleep(wait);
    try {
      const sample = await sampler.sample(pid);
      if (!checkIdentity(sample, expectedIdentity)) identityOk = false;
      samples.push(sample);
    } catch {
      dropped = true;
    }
  }
  if (samples.length !== sampleCount) dropped = true;
  return { samples, dropped, identityOk };
}

function summarizeTail(samples, tailCount) {
  const tail = samples.slice(-tailCount);
  const handles = tail.map((s) => s.handles);
  const minH = Math.min(...handles);
  const maxH = Math.max(...handles);
  return {
    tailCount: tail.length,
    medianHandles: median(handles),
    spanHandles: maxH - minH,
    minHandles: minH,
    maxHandles: maxH,
    medianPrivateBytes: median(tail.map((s) => s.privateBytes)),
    medianThreads: median(tail.map((s) => s.threads)),
    medianRss: median(tail.map((s) => s.rss)),
  };
}

async function runSingleBinaryRegression(label, exePath, opts) {
  const { cycles, cooldownMs, sampleMs, warmupMs } = opts;
  const sampleCount = Math.max(5, Math.floor(cooldownMs / sampleMs));
  const sampler = startSampler();
  const fixture = startFixture(`OrcaUia_${label}`);
  const [, info] = await Promise.all([sampler.ready(), fixture.ready()]);
  const mcp = new McpClient(exePath);
  await mcp.initialize();

  await mcp.callTool('app_attach', { pid: info.pid });
  await mcp.callTool('app_snapshot', {});

  const initSample = await sampler.sample(mcp.pid);
  const identity = {
    pid: initSample.pid,
    processStartTime: initSample.processStartTime,
  };

  let allIdentityOk = true;
  let noDroppedSamples = true;

  // Cold idle period (no subscriptions)
  if (warmupMs > 0) await sleep(warmupMs);

  // 5 consecutive 1s cold baseline samples (B0)
  const coldSamples = [];
  const coldT0 = Date.now();
  for (let i = 0; i < 5; i++) {
    if (i > 0) await sleep(coldT0 + i * sampleMs - Date.now());
    try {
      const s = await sampler.sample(mcp.pid);
      if (!checkIdentity(s, identity)) allIdentityOk = false;
      coldSamples.push(s);
    } catch {
      noDroppedSamples = false;
    }
  }
  if (coldSamples.length !== 5) noDroppedSamples = false;
  const coldSummary = summarizeTail(coldSamples, 5);
  const B0 = coldSummary.medianHandles;
  const b0Span = coldSummary.spanHandles;
  const b0SpanOk = b0Span <= HANDLE_BAND;

  // Helper to run one real subscribe -> UIA event -> poll -> unsubscribe -> cooldown cycle
  async function runOneSubCycle(tag) {
    const preSub = await sampler.sample(mcp.pid);
    if (!checkIdentity(preSub, identity)) allIdentityOk = false;

    const sub = await mcp.callTool('app_events', {
      action: 'subscribe',
      window: { pid: info.pid },
      debounce_ms: 40,
      lease_s: 120,
    });
    if (sub.isError) throw new Error(`[${label}] ${tag} subscribe failed: ${sub.text}`);
    const regHandlers = sub.json.registered_handlers;
    const subId = sub.json.subscription_id;
    let cursor = sub.json.cursor;

    fixture.send(`rename ${tag}_Btn`);
    fixture.send(`value ${tag}_Val`);
    fixture.send(`add ${tag}_Dyn`);
    await sleep(200);

    const poll1 = await mcp.callTool('app_events', { action: 'poll', since: cursor });
    if (poll1.isError || !poll1.json.events || poll1.json.events.length === 0) {
      throw new Error(`[${label}] ${tag} expected observable events, got: ${poll1.text}`);
    }
    cursor = poll1.json.cursor;

    const unsub = await mcp.callTool('app_events', {
      action: 'unsubscribe',
      subscription_id: subId,
    });
    const unsubReceiptTs = Date.now();
    if (unsub.isError) throw new Error(`[${label}] ${tag} unsubscribe failed: ${unsub.text}`);
    const removedHandlers = unsub.json.removed_handlers;
    const rawEvents = unsub.json.raw_events;

    fixture.send(`rename PostUnsub_${tag}`);
    const cd = await collectCooldownSamples(sampler, mcp.pid, identity, sampleCount, sampleMs, unsubReceiptTs);
    if (cd.dropped) noDroppedSamples = false;
    if (!cd.identityOk) allIdentityOk = false;

    const statusRes = await mcp.callTool('app_events', { action: 'status' });
    const oldCursorRes = await mcp.callTool('app_events', { action: 'poll', since: cursor });
    const statusZero =
      !statusRes.isError &&
      statusRes.json.active_subscriptions === 0 &&
      statusRes.json.registered_handlers === 0;
    const unsubCodeOk = oldCursorRes.isError && oldCursorRes.json?.error === 'EVENTS_UNSUBSCRIBED';
    const removedMatch = removedHandlers === regHandlers && regHandlers === 3;

    return {
      preSub,
      registered_handlers: regHandlers,
      removed_handlers: removedHandlers,
      removed_matches_registered: removedMatch,
      raw_events: rawEvents,
      events_observed: poll1.json.events.length,
      status_zero_after_unsub: statusZero,
      old_cursor_error: oldCursorRes.json?.error ?? null,
      unsubscribed_error_ok: unsubCodeOk,
      dropped: cd.dropped,
      identityOk: cd.identityOk,
      samples: cd.samples,
    };
  }

  // Fixed single warmup round -> establishes W0 once
  const warmupRound = await runOneSubCycle('Warmup_0');
  const w0Summary = summarizeTail(warmupRound.samples, 5);
  const W0 = w0Summary.medianHandles;
  const w0Span = w0Summary.spanHandles;
  const w0SpanOk = w0Span <= HANDLE_BAND;
  const M_W0 = {
    handles: W0,
    privateBytes: w0Summary.medianPrivateBytes,
    threads: w0Summary.medianThreads,
    rss: w0Summary.medianRss,
  };
  const warmupProtocolOk =
    !warmupRound.dropped &&
    warmupRound.identityOk &&
    warmupRound.removed_matches_registered &&
    warmupRound.status_zero_after_unsub &&
    warmupRound.unsubscribed_error_ok;

  // 10 scoring cycles in the SAME process (cycle 1 is subscription #2)
  const cycleResults = [];
  const inW0Band = (h) => Math.abs(h - W0) <= HANDLE_BAND;

  for (let c = 1; c <= cycles; c++) {
    const res = await runOneSubCycle(`Cycle_${c}`);
    const last3 = res.samples.slice(-3);
    const last3Summary = summarizeTail(res.samples, 3);
    const last3InW0Band = last3.length === 3 && last3.every((s) => inW0Band(s.handles));
    const H_i = last3Summary.medianHandles;
    const M_i = {
      handles: H_i,
      privateBytes: last3Summary.medianPrivateBytes,
      threads: last3Summary.medianThreads,
      rss: last3Summary.medianRss,
    };
    const passedCycle =
      !res.dropped &&
      res.identityOk &&
      last3InW0Band &&
      res.removed_matches_registered &&
      res.status_zero_after_unsub &&
      res.unsubscribed_error_ok;

    cycleResults.push({
      cycle: c,
      subscriptionIndex: c + 1,
      ...res,
      last3Handles: last3.map((s) => s.handles),
      last3_in_w0_band: last3InW0Band,
      H_i,
      H_i_minus_W0: H_i - W0,
      M_i,
      passed_cycle: passedCycle,
      peak_handles: Math.max(...res.samples.map((s) => s.handles)),
      min_handles: Math.min(...res.samples.map((s) => s.handles)),
      final_sample: res.samples[res.samples.length - 1],
    });
  }

  await mcp.close();
  await fixture.close();
  sampler.close();

  const tailStart = cycles >= 10 ? 5 : Math.floor(cycles / 2);
  const P = median(cycleResults.slice(tailStart).map((c) => c.H_i));
  const passedCycles = cycleResults.filter((r) => r.passed_cycle).length;
  const validW0 = allIdentityOk && noDroppedSamples && b0SpanOk && w0SpanOk && warmupProtocolOk;
  const passedR1 = validW0 && passedCycles === cycles;

  return {
    label,
    exePath,
    identity,
    allIdentityOk,
    noDroppedSamples,
    B0,
    b0Span,
    b0SpanOk,
    M_B0: {
      handles: B0,
      privateBytes: coldSummary.medianPrivateBytes,
      threads: coldSummary.medianThreads,
      rss: coldSummary.medianRss,
    },
    coldSamples,
    W0,
    w0Span,
    w0SpanOk,
    W0_minus_B0: W0 - B0,
    M_W0,
    warmupProtocolOk,
    warmupRound,
    P,
    P_minus_B0: P - B0,
    cycles,
    passedCycles,
    validW0,
    passedR1,
    cycleResults,
  };
}

function evaluatePair(pairIndex, order, a0, cand) {
  const pairValid = a0.passedR1;
  const dW0 = cand.W0 - a0.W0;
  const dW0Cost = cand.W0_minus_B0 - a0.W0_minus_B0;
  const dP = cand.P - a0.P;
  const dPCost = cand.P_minus_B0 - a0.P_minus_B0;

  const dPriv_W0 = cand.M_W0.privateBytes - a0.M_W0.privateBytes;
  const dThr_W0 = cand.M_W0.threads - a0.M_W0.threads;
  const warmup3DOk = dPriv_W0 <= PRIV_LIMIT_BYTES && dThr_W0 <= THR_LIMIT;
  const warmupHandleOk = dW0 <= HANDLE_BAND && dW0Cost <= HANDLE_BAND;
  const tailPlateauOk = dP <= HANDLE_BAND && dPCost <= HANDLE_BAND;

  let firstExceedingCycle = null;
  const perCycle = [];
  for (let i = 0; i < cand.cycleResults.length; i++) {
    const ca = a0.cycleResults[i];
    const cc = cand.cycleResults[i];
    const dHi = cc.H_i - ca.H_i;
    const dPriv_i = cc.M_i.privateBytes - ca.M_i.privateBytes;
    const dThr_i = cc.M_i.threads - ca.M_i.threads;
    const dPrivGrowth_i =
      (cc.M_i.privateBytes - cand.M_W0.privateBytes) -
      (ca.M_i.privateBytes - a0.M_W0.privateBytes);
    const dThrGrowth_i =
      (cc.M_i.threads - cand.M_W0.threads) -
      (ca.M_i.threads - a0.M_W0.threads);

    const handleOk = dHi <= HANDLE_BAND && cc.passed_cycle;
    const privOk = dPriv_i <= PRIV_LIMIT_BYTES && dPrivGrowth_i <= PRIV_LIMIT_BYTES;
    const thrOk = dThr_i <= THR_LIMIT && dThrGrowth_i <= THR_LIMIT;
    const cycleOk = handleOk && privOk && thrOk;
    if (!cycleOk && firstExceedingCycle === null) {
      firstExceedingCycle = cc.cycle;
    }

    perCycle.push({
      cycle: cc.cycle,
      a0_Hi: ca.H_i,
      cand_Hi: cc.H_i,
      dH_i: dHi,
      a0_Hi_minus_W0: ca.H_i_minus_W0,
      cand_Hi_minus_W0: cc.H_i_minus_W0,
      cand_passed_r1_cycle: cc.passed_cycle,
      a0_priv_i: ca.M_i.privateBytes,
      cand_priv_i: cc.M_i.privateBytes,
      dPriv_i,
      dPrivGrowth_i,
      a0_thr_i: ca.M_i.threads,
      cand_thr_i: cc.M_i.threads,
      dThr_i,
      dThrGrowth_i,
      passed: cycleOk,
    });
  }

  const allCyclesOk = perCycle.every((c) => c.passed);
  const pairPassed =
    pairValid &&
    cand.passedR1 &&
    warmupHandleOk &&
    warmup3DOk &&
    tailPlateauOk &&
    allCyclesOk;

  return {
    pairIndex,
    order,
    pairValid,
    pairPassed,
    a0_B0: a0.B0,
    cand_B0: cand.B0,
    a0_W0: a0.W0,
    cand_W0: cand.W0,
    a0_W0_minus_B0: a0.W0_minus_B0,
    cand_W0_minus_B0: cand.W0_minus_B0,
    dW0,
    dW0Cost,
    dPriv_W0,
    dThr_W0,
    warmupHandleOk,
    warmup3DOk,
    tailPlateauDiff: {
      a0_P: a0.P,
      cand_P: cand.P,
      dP,
      dPCost,
      tailPlateauOk,
    },
    firstExceedingCycle,
    perCycle,
  };
}

async function runEventStormScenario(label, exePath, opts) {
  const { cooldownMs, sampleMs, warmupMs, stormCount } = opts;
  const targetMin = Math.max(500, stormCount);
  const targetMax = 1000;
  const sampleCount = Math.max(5, Math.floor(cooldownMs / sampleMs));

  const sampler = startSampler();
  const fixture = startFixture(`OrcaUiaStorm_${label}`);
  const [, info] = await Promise.all([sampler.ready(), fixture.ready()]);
  const mcp = new McpClient(exePath);
  await mcp.initialize();
  await mcp.callTool('app_attach', { pid: info.pid });
  await mcp.callTool('app_snapshot', {});

  const initSample = await sampler.sample(mcp.pid);
  const identity = { pid: initSample.pid, processStartTime: initSample.processStartTime };
  if (warmupMs > 0) await sleep(warmupMs);

  // Establish W0 cleanly first
  const warmSub = await mcp.callTool('app_events', {
    action: 'subscribe',
    window: { pid: info.pid },
    debounce_ms: 40,
    lease_s: 120,
  });
  fixture.send('rename WarmStorm');
  fixture.send('value WarmStormVal');
  await sleep(200);
  await mcp.callTool('app_events', { action: 'poll', since: warmSub.json.cursor });
  await mcp.callTool('app_events', { action: 'unsubscribe', subscription_id: warmSub.json.subscription_id });
  const warmCd = await collectCooldownSamples(sampler, mcp.pid, identity, sampleCount, sampleMs, Date.now());
  const w0Summary = summarizeTail(warmCd.samples, 5);
  const W0 = w0Summary.medianHandles;

  const preStorm = await sampler.sample(mcp.pid);
  const sub = await mcp.callTool('app_events', {
    action: 'subscribe',
    window: { pid: info.pid },
    debounce_ms: 40,
    lease_s: 180,
  });
  if (sub.isError) throw new Error(`[${label}] storm subscribe failed: ${sub.text}`);
  let cursor = sub.json.cursor;

  // Pump 500..1000 real UIA events (property/text changes) in paced batches
  const pairs = Math.ceil((targetMin + 100) / 2); // e.g. 300 pairs -> ~600-800 UIA events
  for (let i = 1; i <= pairs; i++) {
    fixture.send(`rename StormBtn_${i}`);
    fixture.send(`value StormVal_${i}`);
    if (i % 25 === 0) await sleep(20);
  }
  await sleep(350);

  let observedEvents = 0;
  for (let p = 0; p < 20; p++) {
    const poll = await mcp.callTool('app_events', { action: 'poll', since: cursor });
    if (poll.isError) throw new Error(`[${label}] storm poll failed: ${poll.text}`);
    observedEvents += poll.json.events.length;
    cursor = poll.json.cursor;
    if (!poll.json.has_more) break;
  }

  // Top up only if UIA delivered fewer than targetMin raw events
  let st = await mcp.callTool('app_events', { action: 'status', subscription_id: sub.json.subscription_id });
  let extraIdx = 0;
  while (st.json.raw_events < targetMin && extraIdx < 300) {
    extraIdx++;
    fixture.send(`rename StormTop_${extraIdx}`);
    fixture.send(`value StormTopVal_${extraIdx}`);
    if (extraIdx % 25 === 0) await sleep(25);
    if (extraIdx % 50 === 0) {
      await sleep(150);
      st = await mcp.callTool('app_events', { action: 'status', subscription_id: sub.json.subscription_id });
    }
  }
  await sleep(250);
  for (let p = 0; p < 20; p++) {
    const poll = await mcp.callTool('app_events', { action: 'poll', since: cursor });
    if (poll.isError) break;
    observedEvents += poll.json.events.length;
    cursor = poll.json.cursor;
    if (!poll.json.has_more) break;
  }

  const unsub = await mcp.callTool('app_events', {
    action: 'unsubscribe',
    subscription_id: sub.json.subscription_id,
  });
  const unsubTs = Date.now();
  if (unsub.isError) throw new Error(`[${label}] storm unsub failed: ${unsub.text}`);
  const rawEvents = unsub.json.raw_events;

  const cd = await collectCooldownSamples(sampler, mcp.pid, identity, sampleCount, sampleMs, unsubTs);
  const statusAfter = await mcp.callTool('app_events', { action: 'status' });
  const tail3 = summarizeTail(cd.samples, 3);

  const handleSlopePerSec = linearSlope(cd.samples.map((s) => s.handles));
  const privSlopeBytesPerSec = linearSlope(cd.samples.map((s) => s.privateBytes));
  const thrSlopePerSec = linearSlope(cd.samples.map((s) => s.threads));

  await mcp.close();
  await fixture.close();
  sampler.close();

  const statusZero =
    !statusAfter.isError &&
    statusAfter.json.active_subscriptions === 0 &&
    statusAfter.json.registered_handlers === 0;
  const inW0Band = cd.samples.slice(-3).every((s) => Math.abs(s.handles - W0) <= HANDLE_BAND);
  const rawInRange = rawEvents >= targetMin && rawEvents <= targetMax;
  const privDelta = tail3.medianPrivateBytes - w0Summary.medianPrivateBytes;
  const thrDelta = tail3.medianThreads - w0Summary.medianThreads;
  const cooldownSlopeOk = handleSlopePerSec <= 0.1 && privSlopeBytesPerSec <= 64 * 1024;

  return {
    label,
    identity,
    W0,
    M_W0: {
      handles: W0,
      privateBytes: w0Summary.medianPrivateBytes,
      threads: w0Summary.medianThreads,
      rss: w0Summary.medianRss,
    },
    preStorm,
    raw_events: rawEvents,
    raw_in_500_1000: rawInRange,
    observed_events: observedEvents,
    removed_handlers: unsub.json.removed_handlers,
    status_zero_after_unsub: statusZero,
    identityOk: !warmCd.dropped && warmCd.identityOk && !cd.dropped && cd.identityOk,
    cooldownTail3: tail3,
    delta_handles_vs_W0: tail3.medianHandles - W0,
    delta_priv_vs_W0: privDelta,
    delta_threads_vs_W0: thrDelta,
    last3_in_w0_band: inW0Band,
    handleSlopePerSec,
    privSlopeBytesPerSec,
    thrSlopePerSec,
    cooldownSlopeOk,
    samples: cd.samples,
    passed:
      rawInRange &&
      observedEvents > 0 &&
      unsub.json.removed_handlers === 3 &&
      statusZero &&
      !cd.dropped &&
      cd.identityOk &&
      inW0Band &&
      cooldownSlopeOk &&
      thrDelta <= THR_LIMIT,
  };
}

async function runKillWindowsScenario(label, exePath, opts) {
  const { cooldownMs, sampleMs, stormWindows } = opts;
  const sampleCount = Math.max(5, Math.floor(cooldownMs / sampleMs));

  const sampler = startSampler();
  const baseFix = startFixture(`OrcaUiaKillBase_${label}`);
  const [, baseInfo] = await Promise.all([sampler.ready(), baseFix.ready()]);
  const mcp = new McpClient(exePath);
  await mcp.initialize();
  await mcp.callTool('app_attach', { pid: baseInfo.pid });
  const initSample = await sampler.sample(mcp.pid);
  const identity = { pid: initSample.pid, processStartTime: initSample.processStartTime };

  const preKills = await sampler.sample(mcp.pid);
  const windowRuns = [];

  for (let w = 1; w <= stormWindows; w++) {
    const preSample = await sampler.sample(mcp.pid);
    const tf = startFixture(`OrcaUiaKillWin_${label}_${w}`);
    const ti = await tf.ready();

    const sub = await mcp.callTool('app_events', {
      action: 'subscribe',
      window: { pid: ti.pid },
      debounce_ms: 40,
      lease_s: 120,
    });
    if (sub.isError) throw new Error(`[${label}] kill win ${w} sub failed: ${sub.text}`);
    const regHandlers = sub.json.registered_handlers;
    let cursor = sub.json.cursor;

    tf.send(`rename KillEvt_${w}`);
    tf.send(`value KillVal_${w}`);
    await sleep(120);
    const livePoll = await mcp.callTool('app_events', { action: 'poll', since: cursor });
    if (!livePoll.isError && livePoll.json?.cursor) cursor = livePoll.json.cursor;

    const killStart = Date.now();
    await tf.kill();
    await sleep(150);

    const gonePoll = await mcp.callTool('app_events', { action: 'poll', since: cursor });
    const statusRes = await mcp.callTool('app_events', { action: 'status' });
    const cleanupElapsedMs = Date.now() - killStart;
    const postSample = await sampler.sample(mcp.pid);

    const targetGoneOk = gonePoll.isError && gonePoll.json?.error === 'EVENTS_TARGET_GONE';
    const statusZero =
      !statusRes.isError &&
      statusRes.json.active_subscriptions === 0 &&
      statusRes.json.registered_handlers === 0;

    windowRuns.push({
      windowIndex: w,
      targetPid: ti.pid,
      registered_handlers: regHandlers,
      targetGoneOk,
      goneError: gonePoll.json?.error ?? null,
      statusZero,
      cleanupElapsedMs,
      identityOk: checkIdentity(postSample, identity),
      preSample,
      postSample,
    });
  }

  const cd = await collectCooldownSamples(sampler, mcp.pid, identity, sampleCount, sampleMs, Date.now());
  const tail3 = summarizeTail(cd.samples, 3);

  await mcp.close();
  await baseFix.close();
  sampler.close();

  const postHandles = windowRuns.map((w) => w.postSample.handles);
  const postPriv = windowRuns.map((w) => w.postSample.privateBytes);
  const postThr = windowRuns.map((w) => w.postSample.threads);

  const handleSlopePerWindow = linearSlope(postHandles);
  const privSlopeBytesPerWindow = linearSlope(postPriv);
  const thrSlopePerWindow = linearSlope(postThr);
  const cooldownHandleSlopePerSec = linearSlope(cd.samples.map((s) => s.handles));
  const cooldownPrivSlopeBytesPerSec = linearSlope(cd.samples.map((s) => s.privateBytes));
  const lastPost = windowRuns[windowRuns.length - 1].postSample;

  const allTargetGoneOk = windowRuns.every((w) => w.targetGoneOk && w.statusZero && w.identityOk);
  const cooldownStable = tail3.medianHandles - lastPost.handles <= HANDLE_BAND;

  return {
    label,
    identity,
    stormWindows,
    preKills,
    allTargetGoneOk,
    maxCleanupMs: Math.max(...windowRuns.map((w) => w.cleanupElapsedMs)),
    handleSlopePerWindow,
    privSlopeBytesPerWindow,
    thrSlopePerWindow,
    cooldownHandleSlopePerSec,
    cooldownPrivSlopeBytesPerSec,
    cooldownTail3: tail3,
    cooldownHandleDeltaVsLastKill: tail3.medianHandles - lastPost.handles,
    cooldownPrivDeltaVsLastKill: tail3.medianPrivateBytes - lastPost.privateBytes,
    windowRuns,
    cooldownSamples: cd.samples,
    passed: allTargetGoneOk && !cd.dropped && cd.identityOk && cooldownStable,
  };
}

async function runEdgeAndProtocolChecks(baselineExe, candidateExe) {
  const fixture = startFixture('OrcaUiaEdgeFixture');
  const info = await fixture.ready();
  const mcp = new McpClient(candidateExe);
  await mcp.initialize();
  await mcp.callTool('app_attach', { pid: info.pid });

  // 1. Lease expiration (EVENTS_LEASE_EXPIRED)
  const leaseSub = await mcp.callTool('app_events', {
    action: 'subscribe',
    window: { pid: info.pid },
    lease_s: 1,
  });
  await sleep(1400);
  const leasePoll = await mcp.callTool('app_events', {
    action: 'poll',
    since: leaseSub.json.cursor,
  });
  const leaseStatus = await mcp.callTool('app_events', { action: 'status' });
  const leaseOk =
    leasePoll.isError &&
    leasePoll.json?.error === 'EVENTS_LEASE_EXPIRED' &&
    leaseStatus.json?.active_subscriptions === 0 &&
    leaseStatus.json?.registered_handlers === 0;

  // 2. Target gone (EVENTS_TARGET_GONE)
  const tempFix = startFixture('OrcaUiaTempGone');
  const tempInfo = await tempFix.ready();
  const goneSub = await mcp.callTool('app_events', {
    action: 'subscribe',
    window: { pid: tempInfo.pid },
  });
  await tempFix.close();
  await sleep(300);
  const gonePoll = await mcp.callTool('app_events', {
    action: 'poll',
    since: goneSub.json.cursor,
  });
  const goneStatus = await mcp.callTool('app_events', { action: 'status' });
  const targetGoneOk =
    gonePoll.isError &&
    gonePoll.json?.error === 'EVENTS_TARGET_GONE' &&
    goneStatus.json?.active_subscriptions === 0 &&
    goneStatus.json?.registered_handlers === 0;

  // 3. Two concurrent subscriptions negative test
  const subA = await mcp.callTool('app_events', {
    action: 'subscribe',
    window: { pid: info.pid },
    debounce_ms: 30,
  });
  const subB = await mcp.callTool('app_events', {
    action: 'subscribe',
    window: { pid: info.pid },
    debounce_ms: 30,
  });
  await mcp.callTool('app_events', {
    action: 'unsubscribe',
    subscription_id: subA.json.subscription_id,
  });
  fixture.send('rename TwoSubCheck');
  await sleep(200);
  const pollB = await mcp.callTool('app_events', {
    action: 'poll',
    since: subB.json.cursor,
  });
  const pollA = await mcp.callTool('app_events', {
    action: 'poll',
    since: subA.json.cursor,
  });
  await mcp.callTool('app_events', {
    action: 'unsubscribe',
    subscription_id: subB.json.subscription_id,
  });
  const concurrentIsoOk =
    !pollB.isError &&
    Array.isArray(pollB.json?.events) &&
    pollB.json.events.length > 0 &&
    pollA.isError &&
    pollA.json?.error === 'EVENTS_UNSUBSCRIBED';

  await mcp.close();

  // 4. Partial registration failure rollback (acceptance-only fault injection env var)
  const failMcp = new McpClient(candidateExe, { ORCA_UIA_TEST_INJECT_SUBSCRIBE_FAIL_STEP: '2' });
  await failMcp.initialize();
  const failSub = await failMcp.callTool('app_events', {
    action: 'subscribe',
    window: { pid: info.pid },
  });
  const failStatus = await failMcp.callTool('app_events', { action: 'status' });
  await failMcp.close();
  const partialRollbackOk =
    failSub.isError &&
    failStatus.json?.active_subscriptions === 0 &&
    failStatus.json?.registered_handlers === 0;

  // 5. 10-tool list & old tool compatibility vs baseline
  let compatOk = true;
  let compatDetails = {};
  if (baselineExe) {
    const baseClient = new McpClient(baselineExe);
    const candClient = new McpClient(candidateExe);
    await baseClient.initialize();
    await candClient.initialize();

    const baseTools = await baseClient.request('tools/list', {});
    const candTools = await candClient.request('tools/list', {});
    const baseToolNames = baseTools.result.tools.map((t) => t.name);
    const candToolNames = candTools.result.tools.map((t) => t.name);
    const non063Match = baseTools.result.tools.every((bt, idx) => {
      const ct = candTools.result.tools[idx];
      if (!ct || bt.name !== ct.name) return false;
      if (bt.name === 'app_snapshot' || bt.name === 'app_events') return true;
      return JSON.stringify(bt) === JSON.stringify(ct);
    });
    const candSnapTool = candTools.result.tools.find((t) => t.name === 'app_snapshot');
    const candEvtTool = candTools.result.tools.find((t) => t.name === 'app_events');
    const snapSchemaOk = Boolean(
      candSnapTool?.inputSchema?.properties?.breadth_first &&
      candSnapTool?.inputSchema?.properties?.skip_zero_rect &&
      candSnapTool?.description?.includes('Ids die on the next snapshot.')
    );
    const evtSchemaOk = Boolean(
      candEvtTool?.inputSchema?.properties?.kinds?.items?.description?.includes('window_opened') &&
      !candEvtTool?.inputSchema?.properties?.window_scope
    );
    const toolsMatch =
      baseToolNames.length === 10 &&
      JSON.stringify(baseToolNames) === JSON.stringify(candToolNames) &&
      non063Match &&
      snapSchemaOk &&
      evtSchemaOk;

    const bAttach = await baseClient.callTool('app_attach', { pid: info.pid });
    const cAttach = await candClient.callTool('app_attach', { pid: info.pid });
    // 0.6.4 adds preload_sampled (and a warning when a preload sample lands on zero nodes).
    // Comparing the whole object would fail against the 0.6.3 baseline, so compare the
    // fields both versions have, one by one, and verify the new fields separately below.
    const ATTACH_COMMON_FIELDS = ['attached', 'pid', 'hwnd', 'rect', 'nodes', 'preload_ms'];
    const attachFieldDiff = ATTACH_COMMON_FIELDS.filter((k) => {
      const bv = stripTiming(bAttach.json ?? {})[k];
      const cv = stripTiming(cAttach.json ?? {})[k];
      return JSON.stringify(bv) !== JSON.stringify(cv);
    });
    const attachMatch =
      !bAttach.isError && !cAttach.isError && attachFieldDiff.length === 0;

    const bSnap = await baseClient.callTool('app_snapshot', {});
    const cSnap = await candClient.callTool('app_snapshot', {});
    const snapHasMaxDepth = / max_depth=-?\d+ /.test(cSnap.text.split('\n')[0] || '');
    const snapMatch =
      snapHasMaxDepth &&
      stripSnapshotHeaderTiming(bSnap.text) === stripSnapshotHeaderTiming(cSnap.text);

    const bWarm = await baseClient.callTool('app_warmup', { min_nodes: 1, timeout_ms: 2000 });
    const cWarm = await candClient.callTool('app_warmup', { min_nodes: 1, timeout_ms: 2000 });
    const warmMatch =
      JSON.stringify(stripTiming(bWarm.json)) === JSON.stringify(stripTiming(cWarm.json));

    const bWin = await baseClient.callTool('app_window', { action: 'list', pid: info.pid });
    const cWin = await candClient.callTool('app_window', { action: 'list', pid: info.pid });
    const winMatch =
      JSON.stringify(stripTiming(bWin.json)) === JSON.stringify(stripTiming(cWin.json));

    await baseClient.close();
    await candClient.close();

    compatOk = toolsMatch && attachMatch && snapMatch && warmMatch && winMatch;
    compatDetails = {
      toolCount: candToolNames.length,
      toolsMatch,
      attachMatch,
      attachFieldDiff,
      snapMatch,
      warmMatch,
      winMatch,
    };
  }

  await fixture.close();
  return {
    leaseOk,
    leaseError: leasePoll.json?.error,
    targetGoneOk,
    targetGoneError: gonePoll.json?.error,
    concurrentIsoOk,
    partialRollbackOk,
    compatOk,
    compatDetails,
    allPassed: leaseOk && targetGoneOk && concurrentIsoOk && partialRollbackOk && compatOk,
  };
}

async function runV063Suite(baselineExe, candidateExe) {
  const results = {
    startedAt: new Date().toISOString(),
    baselineExe,
    candidateExe,
    groups: {},
  };

  function parseSnapHeader(text) {
    const first = (text || '').split('\n')[0] || '';
    const m = first.match(/nodes=(\d+) elapsed_ms=(\d+) truncated=(true|false) unreadable=(\d+) max_depth=(-?\d+)/);
    return m ? {
      nodes: Number(m[1]),
      elapsed_ms: Number(m[2]),
      truncated: m[3] === 'true',
      unreadable: Number(m[4]),
      max_depth: Number(m[5]),
      header: first,
    } : null;
  }

  // === Group A: Baseline & Contract ===
  {
    const mcp = new McpClient(candidateExe);
    const init = await mcp.initialize();
    const tools = await mcp.request('tools/list', {});
    await mcp.close();

    const list = tools.result?.tools || [];
    const snap = list.find((t) => t.name === 'app_snapshot');
    const evt = list.find((t) => t.name === 'app_events');
    const act = list.find((t) => t.name === 'app_act');

    const groupA = {
      evidenceType: 'real_runtime',
      protocolVersion: init.result?.protocolVersion,
      serverVersion: init.result?.serverInfo?.version,
      toolCount: list.length,
      hasBreadthFirst: !!snap?.inputSchema?.properties?.breadth_first,
      hasSkipZeroRect: !!snap?.inputSchema?.properties?.skip_zero_rect,
      keepsIdsDieText: !!snap?.description?.includes('Ids die on the next snapshot.'),
      hasWindowOpenedKind: !!evt?.inputSchema?.properties?.kinds?.items?.description?.includes('window_opened'),
      noWindowScope: !evt?.inputSchema?.properties?.window_scope,
      noHwndOrRootTarget: !snap?.inputSchema?.properties?.hwnd && !snap?.inputSchema?.properties?.root && !act?.inputSchema?.properties?.hwnd && !act?.inputSchema?.properties?.root,
    };
    groupA.passed =
      groupA.protocolVersion === '2025-03-26' &&
      groupA.serverVersion === '0.7.0' &&
      groupA.toolCount === 10 &&
      groupA.hasBreadthFirst &&
      groupA.hasSkipZeroRect &&
      groupA.keepsIdsDieText &&
      groupA.hasWindowOpenedKind &&
      groupA.noWindowScope &&
      groupA.noHwndOrRootTarget;
    results.groups.A_contract = groupA;
  }

  // === Group B & C: Snapshot (BFS, max_depth, skip_zero_rect) & IDs ===
  {
    const fix = startV063Fixture('V063SnapFix', false);
    const emptyFix = startV063Fixture('V063EmptyFix', true);
    const [info, emptyInfo] = await Promise.all([fix.ready(), emptyFix.ready()]);

    const cand = new McpClient(candidateExe);
    await cand.initialize();
    const base = baselineExe ? new McpClient(baselineExe) : null;
    if (base) await base.initialize();

    const cAttachReal = await cand.callTool('app_attach', { pid: info.pid });
    if (base) await base.callTool('app_attach', { pid: info.pid });

    const cDfs = await cand.callTool('app_snapshot', {});
    const cDfsHdr = parseSnapHeader(cDfs.text);
    const bDfs = base ? await base.callTool('app_snapshot', {}) : null;
    const defaultMatchesBaseline = !bDfs || (stripSnapshotHeaderTiming(bDfs.text) === stripSnapshotHeaderTiming(cDfs.text));

    // Exact budget: truncated=false
    const cExact = await cand.callTool('app_snapshot', { max_nodes: cDfsHdr.nodes });
    const cExactHdr = parseSnapHeader(cExact.text);

    // Wide-layer half-truncation with BFS (max_nodes=2 on Wide1..Wide4)
    const cBfsHalf = await cand.callTool('app_snapshot', { breadth_first: true, max_nodes: 2 });
    const cBfsHalfHdr = parseSnapHeader(cBfsHalf.text);
    const bfsFirstLines = cBfsHalf.text.split('\n').slice(1, 3);
    const bfsHitsWide12 = bfsFirstLines.length === 2 && bfsFirstLines[0].includes('Wide1') && bfsFirstLines[1].includes('Wide2');

    // BFS max_nodes=4 -> all 4 shallow Wide buttons, max_depth=0, truncated=true
    const cBfs4 = await cand.callTool('app_snapshot', { breadth_first: true, max_nodes: 4 });
    const cBfs4Hdr = parseSnapHeader(cBfs4.text);

    // skip_zero_rect=true vs false
    const cZeroOff = await cand.callTool('app_snapshot', { interactive_only: false, skip_zero_rect: false });
    const cZeroOn = await cand.callTool('app_snapshot', { interactive_only: false, skip_zero_rect: true });
    const cBfsZeroOn = await cand.callTool('app_snapshot', { interactive_only: false, breadth_first: true, skip_zero_rect: true });
    const zeroHostInOff = cZeroOff.text.includes('"ZeroHost"');
    const zeroHostOmittedInOn = !cZeroOn.text.includes('"ZeroHost"');
    const insideZeroKeptInOn = cZeroOn.text.includes('"InsideZero"');
    const insideZeroLineOff = cZeroOff.text.split('\n').find((l) => l.includes('"InsideZero"')) || '';
    const insideZeroLineBfsOn = cBfsZeroOn.text.split('\n').find((l) => l.includes('"InsideZero"')) || '';
    const indentOf = (l) => (l.match(/^(\s*)/)?.[1].length ?? -1);
    const bfsZeroParentKeepsIndent = !cBfsZeroOn.text.includes('"ZeroHost"') && insideZeroLineBfsOn.length > 0 && indentOf(insideZeroLineBfsOn) === indentOf(insideZeroLineOff);
    const bfsZeroAnchorAct = await cand.callTool('app_act', { action: 'click', type: 'Button', name: 'InsideZero', anchor: 'ZeroHost' });

    // Synthetic BoundingRectangle failure injection -> row kept with [unreadable], even when skip_zero_rect=true
    const rectFailMcp = new McpClient(candidateExe, { ORCA_UIA_TEST_INJECT_RECT_FAIL_NAME: 'Wide1' });
    await rectFailMcp.initialize();
    await rectFailMcp.callTool('app_attach', { pid: info.pid });
    const rectFailSnap = await rectFailMcp.callTool('app_snapshot', { skip_zero_rect: true });
    await rectFailMcp.close();
    const rectFailHdr = parseSnapHeader(rectFailSnap.text);
    const rectFailLine = rectFailSnap.text.split('\n').find((l) => l.includes('"Wide1"')) || '';
    const rectFailKeptUnreadable = rectFailLine.includes('[unreadable]') && (rectFailHdr?.unreadable ?? 0) >= 1;

    // Empty tree -> max_depth=-1
    const cAttachEmpty = await cand.callTool('app_attach', { pid: emptyInfo.pid });
    const cEmpty = await cand.callTool('app_snapshot', { interactive_only: true });
    const cEmptyHdr = parseSnapHeader(cEmpty.text);

    // Group B2: preload tri-state on app_attach (candidate only; 0.6.3 has no preload_sampled).
    // nodes === null and nodes === 0 are two different states: never coerce null to 0.
    const cAttachNoPreload = await cand.callTool('app_attach', { pid: info.pid, preload: false });
    const attachPreloadFalse = {
      sampledFalse: cAttachNoPreload.json?.preload_sampled === false,
      nodesIsNull: cAttachNoPreload.json?.nodes === null,
      noWarning: cAttachNoPreload.json?.warning === undefined,
    };
    const attachPreloadZero = {
      sampledTrue: cAttachEmpty.json?.preload_sampled === true,
      nodesIsZero: cAttachEmpty.json?.nodes === 0,
      hasWarning: typeof cAttachEmpty.json?.warning === 'string' && cAttachEmpty.json.warning.length > 0,
    };
    const attachPreloadNodes = {
      sampledTrue: cAttachReal.json?.preload_sampled === true,
      nodesPositive: Number.isInteger(cAttachReal.json?.nodes) && cAttachReal.json.nodes > 0,
      noWarning: cAttachReal.json?.warning === undefined,
    };
    const attachPreloadOk =
      attachPreloadFalse.sampledFalse && attachPreloadFalse.nodesIsNull && attachPreloadFalse.noWarning &&
      attachPreloadZero.sampledTrue && attachPreloadZero.nodesIsZero && attachPreloadZero.hasWarning &&
      attachPreloadNodes.sampledTrue && attachPreloadNodes.nodesPositive && attachPreloadNodes.noWarning;

    // Group B3: preload tri-state on app_launch (candidate only). The 0.6.3 baseline has no
    // `preload` argument and no `preload_sampled`, so launch is not compared against it.
    let launchPreloadOk = true;
    let launchPreload = { skipped: 'no pwsh' };
    const pwshExe = (() => {
      try { return execSync('where pwsh', { encoding: 'utf8' }).split(/\r?\n/).map((s) => s.trim()).filter(Boolean)[0] || null; }
      catch { return null; }
    })();
    if (pwshExe) {
      const fixtureScript = path.join(__dirname, 'fixtures', 'v063-fixture.ps1');
      const launchedPids = [];
      const launchFixture = async (tag, extraArgs, extra) => {
        const title = `OrcaUiaLaunch_${tag}`;
        const args = ['-NoProfile', '-File', `"${fixtureScript}"`, '-Title', title].concat(extraArgs || []).join(' ');
        const r = await cand.callTool('app_launch', Object.assign({
          path: pwshExe, args, title_contains: title, preload_ms: 1200,
        }, extra || {}));
        if (Number.isInteger(r.json?.pid) && r.json.pid > 0) launchedPids.push(r.json.pid);
        return r;
      };
      try {
        const lFalse = await launchFixture('NoPreload', [], { preload: false });
        const lZero = await launchFixture('Empty', ['-EmptyTree']);
        const lNodes = await launchFixture('Nodes');
        launchPreload = {
          falseSkips: {
            sampledFalse: lFalse.json?.preload_sampled === false,
            nodesIsNull: lFalse.json?.nodes === null,
            noWarning: lFalse.json?.warning === undefined,
          },
          emptyTreeWarns: {
            sampledTrue: lZero.json?.preload_sampled === true,
            nodesIsZero: lZero.json?.nodes === 0,
            hasWarning: typeof lZero.json?.warning === 'string' && lZero.json.warning.length > 0,
          },
          nodesWindowQuiet: {
            sampledTrue: lNodes.json?.preload_sampled === true,
            nodesPositive: Number.isInteger(lNodes.json?.nodes) && lNodes.json.nodes > 0,
            noWarning: lNodes.json?.warning === undefined,
          },
        };
        launchPreloadOk =
          launchPreload.falseSkips.sampledFalse && launchPreload.falseSkips.nodesIsNull && launchPreload.falseSkips.noWarning &&
          launchPreload.emptyTreeWarns.sampledTrue && launchPreload.emptyTreeWarns.nodesIsZero && launchPreload.emptyTreeWarns.hasWarning &&
          launchPreload.nodesWindowQuiet.sampledTrue && launchPreload.nodesWindowQuiet.nodesPositive && launchPreload.nodesWindowQuiet.noWarning;
      } finally {
        for (const pid of launchedPids) {
          try { process.kill(pid); } catch {}
        }
        await sleep(300);
        await cand.callTool('app_attach', { pid: info.pid });
      }
    }

    // Group C: IDs & Anchors on V063SnapFix
    await cand.callTool('app_attach', { pid: info.pid });
    const snap1 = await cand.callTool('app_snapshot', { interactive_only: false, skip_zero_rect: true });
    const snap1Lines = snap1.text.split('\n').slice(1).filter(Boolean);
    const lastIdMatch = snap1Lines[snap1Lines.length - 1]?.match(/^\s*(e\d+)\s/);
    const highId = lastIdMatch ? lastIdMatch[1] : null;

    // Ambiguous DupBtn without anchor
    const ambig = await cand.callTool('app_act', { action: 'click', type: 'Button', name: 'DupBtn' });
    // Unique DupBtn with anchor GroupB
    const uniq = await cand.callTool('app_act', { action: 'click', type: 'Button', name: 'DupBtn', anchor: 'GroupB' });
    // InsideZero with anchor ZeroHost even when skip_zero_rect=true omitted ZeroHost
    const insideLine = snap1Lines.find((l) => l.includes('"InsideZero"'));
    const insideId = snap1.structured?.nodes?.find((n) => n.name === 'InsideZero')?.qualified_id
      || insideLine?.match(/^\s*(e\d+)\s/)?.[1];
    const insideAct = insideId ? await cand.callTool('app_act', { action: 'click', id: insideId }) : { isError: true };

    // Take smaller second snapshot (max_nodes=1) -> highId in current gen becomes UNKNOWN_ID, e1 points to new e1
    const snap2 = await cand.callTool('app_snapshot', { max_nodes: 1 });
    const snap2Token = snap2.structured?.capture?.snapshot_token;
    const highQidCurrentGen = (highId && snap2Token) ? `${highId}@${snap2Token}` : highId;
    const staleHigh = highQidCurrentGen ? await cand.callTool('app_act', { action: 'click', id: highQidCurrentGen }) : { isError: true, json: { error: 'UNKNOWN_ID' } };

    // Test valid qualified ID before and after app_events poll / app_snapshot since
    const snapForEvt = await cand.callTool('app_snapshot', {});
    const wide1Line = snapForEvt.text.split('\n').find((l) => l.includes('"Wide1"'));
    const wide1Id = snapForEvt.structured?.nodes?.find((n) => n.name === 'Wide1')?.qualified_id
      || wide1Line?.match(/^\s*(e\d+)\s/)?.[1];
    const evtSub = await cand.callTool('app_events', { action: 'subscribe', window: { pid: info.pid }, debounce_ms: 20 });
    await cand.callTool('app_events', { action: 'poll', since: evtSub.json.cursor });
    await cand.callTool('app_snapshot', { since: evtSub.json.cursor });
    const wide1ActAfter = wide1Id ? await cand.callTool('app_act', { action: 'click', id: wide1Id }) : { isError: true };
    await cand.callTool('app_events', { action: 'unsubscribe', subscription_id: evtSub.json.subscription_id });

    await cand.close();
    if (base) await base.close();
    await fix.close();
    await emptyFix.close();

    const groupB = {
      evidenceType: 'real_uia_plus_synthetic_fault_injection',
      defaultMatchesBaseline,
      cDfsHdr,
      cExactHdr,
      cBfsHalfHdr,
      bfsHitsWide12,
      cBfs4Hdr,
      zeroHostInOff,
      zeroHostOmittedInOn,
      insideZeroKeptInOn,
      bfsZeroParentKeepsIndent,
      bfsZeroAnchorActOk: !bfsZeroAnchorAct.isError,
      cEmptyHdr,
      attachPreload: {
        falseSkips: attachPreloadFalse,
        emptyTreeWarns: attachPreloadZero,
        nodesWindowQuiet: attachPreloadNodes,
      },
      launchPreload,
      syntheticFaultInjections: {
        rectFailKeptUnreadable,
      },
    };
    groupB.passed =
      defaultMatchesBaseline &&
      cDfsHdr !== null &&
      cDfsHdr.max_depth >= 3 &&
      cExactHdr?.truncated === false &&
      cBfsHalfHdr?.truncated === true &&
      cBfsHalfHdr?.max_depth === 0 &&
      bfsHitsWide12 &&
      cBfs4Hdr?.truncated === true &&
      cBfs4Hdr?.max_depth === 0 &&
      zeroHostInOff &&
      zeroHostOmittedInOn &&
      insideZeroKeptInOn &&
      bfsZeroParentKeepsIndent &&
      !bfsZeroAnchorAct.isError &&
      cEmptyHdr?.nodes === 0 &&
      cEmptyHdr?.max_depth === -1 &&
      cEmptyHdr?.truncated === false &&
      rectFailKeptUnreadable &&
      attachPreloadOk &&
      launchPreloadOk;
    results.groups.B_snapshot = groupB;

    const groupC = {
      evidenceType: 'real_uia',
      ambigError: ambig.json?.error,
      uniqOk: !uniq.isError && uniq.json?.ok === true,
      insideActOk: !insideAct.isError,
      staleHighError: staleHigh.json?.error,
      wide1ActAfterOk: !wide1ActAfter.isError,
    };
    groupC.passed =
      groupC.ambigError === 'AMBIGUOUS_MATCH' &&
      groupC.uniqOk &&
      groupC.insideActOk &&
      groupC.staleHighError === 'UNKNOWN_ID' &&
      groupC.wide1ActAfterOk;
    results.groups.C_ids = groupC;
  }

  // === Group D, E, F: Native window_opened, Pagination, Errors, Skeleton, Busy ===
  {
    const fixA = startV063Fixture('V063ProcA', false);
    const fixB = startV063Fixture('V063ProcB', false);
    const [infoA, infoB] = await Promise.all([fixA.ready(), fixB.ready()]);

    const mcp = new McpClient(candidateExe);
    await mcp.initialize();

    // 1. window_opened without attach -> NOT_ATTACHED
    const noAttachSub = await mcp.callTool('app_events', { action: 'subscribe', kinds: ['window_opened'] });

    // 2. Default subscribe (old kinds) does NOT start desktop watcher
    const defSub = await mcp.callTool('app_events', { action: 'subscribe', window: { pid: infoA.pid } });
    const statusDef = await mcp.callTool('app_events', { action: 'status' });
    await mcp.callTool('app_events', { action: 'unsubscribe', subscription_id: defSub.json.subscription_id });

    // 3. Attach A, subscribe 2 desktop watchers on A (shared 1 registration)
    await mcp.callTool('app_attach', { pid: infoA.pid });
    const subA1 = await mcp.callTool('app_events', { action: 'subscribe', kinds: ['window_opened'] });
    const subA2 = await mcp.callTool('app_events', { action: 'subscribe', kinds: ['window_opened'] });
    const stShared = await mcp.callTool('app_events', { action: 'status' });

    // Open real window on A & B
    await fixA.sendAndWait('open WinA_1|normal');
    await fixB.sendAndWait('open WinB_1|normal');
    await sleep(250);

    const pollA1 = await mcp.callTool('app_events', { action: 'poll', since: subA1.json.cursor });
    const pollA2 = await mcp.callTool('app_events', { action: 'poll', since: subA2.json.cursor });

    // Attach B, subscribe SubB (must NOT get old WinB_1 or WinA_1)
    await mcp.callTool('app_attach', { pid: infoB.pid });
    const subB = await mcp.callTool('app_events', { action: 'subscribe', kinds: ['window_opened'] });
    const pollB_early = await mcp.callTool('app_events', { action: 'poll', since: subB.json.cursor });

    // Open WinA_2 and WinB_2
    await fixA.sendAndWait('open WinA_2|normal');
    await fixB.sendAndWait('open WinB_2|normal');
    await sleep(250);

    const pollA1_2 = await mcp.callTool('app_events', { action: 'poll', since: pollA1.json.cursor });
    const pollB_2 = await mcp.callTool('app_events', { action: 'poll', since: subB.json.cursor });

    // 4. Pagination & since equivalence (Group E)
    // Poll A2 with since from pollA2.json.cursor via BOTH poll and app_snapshot since
    const pollA2_2 = await mcp.callTool('app_events', { action: 'poll', since: pollA2.json.cursor });
    const sinceA2_2 = await mcp.callTool('app_snapshot', { since: pollA2.json.cursor });
    const poll512 = await mcp.callTool('app_events', { action: 'poll', since: pollA2.json.cursor, max_bytes: 512 });
    const replayA2 = await mcp.callTool('app_events', { action: 'poll', since: pollA2.json.cursor, max_bytes: 16384 });

    // 5. Tri-state, offscreen, close race, >30 children skeleton (Group F) on B
    await fixB.sendAndWait('open MinWin|minimized');
    await fixB.sendAndWait('open OffWin|offscreen');
    await fixB.sendAndWait('open_many_children Many35|35');
    const raceWarmup = mcp.callTool('app_warmup', { min_nodes: 999999, timeout_ms: 600 });
    await sleep(30);
    await fixB.sendAndWait('open_close RaceWin|150');
    await raceWarmup;
    await sleep(250);
    const pollB_states = await mcp.callTool('app_events', { action: 'poll', since: pollB_2.json.cursor });

    // 6. Busy main thread (Group F): occupy Engine STA with app_warmup timeout_ms=600 while opening 3 windows on B
    const busyWarmup = mcp.callTool('app_warmup', { min_nodes: 999999, timeout_ms: 600 });
    await sleep(50);
    await fixB.sendAndWait('open BusyWin_1|normal');
    await fixB.sendAndWait('open BusyWin_2|normal');
    await fixB.sendAndWait('open BusyWin_3|normal');
    await busyWarmup;
    await sleep(250);
    const pollB_busy = await mcp.callTool('app_events', { action: 'poll', since: pollB_states.json.cursor });

    // 7. Mixed subscription on a temporary child window of procB -> close child window -> subtree detaches, desktop continues
    await fixB.sendAndWait('open MixedTarget|normal');
    const subMixed = await mcp.callTool('app_events', {
      action: 'subscribe',
      window: { title_contains: 'MixedTarget' },
      kinds: ['structure', 'window_opened'],
    });
    await fixB.sendAndWait('close_children');
    await sleep(200);
    const stAfterChildClose = await mcp.callTool('app_events', { action: 'status', subscription_id: subMixed.json.subscription_id });
    await fixB.sendAndWait('open AfterMixedClose|normal');
    await sleep(250);
    const pollMixedAfter = await mcp.callTool('app_events', { action: 'poll', since: subMixed.json.cursor });

    // Unsubscribe all and check removed_handlers & idle status
    const unsubA1 = await mcp.callTool('app_events', { action: 'unsubscribe', subscription_id: subA1.json.subscription_id });
    const unsubA2 = await mcp.callTool('app_events', { action: 'unsubscribe', subscription_id: subA2.json.subscription_id });
    const unsubB = await mcp.callTool('app_events', { action: 'unsubscribe', subscription_id: subB.json.subscription_id });
    const unsubMixed = await mcp.callTool('app_events', { action: 'unsubscribe', subscription_id: subMixed.json.subscription_id });
    const stIdle = await mcp.callTool('app_events', { action: 'status' });

    // Desktop single-subscription real lease expiration -> watcher closes -> re-subscribe works
    const subLease = await mcp.callTool('app_events', { action: 'subscribe', kinds: ['window_opened'], lease_s: 1 });
    await sleep(1300);
    const pollLeaseExp = await mcp.callTool('app_events', { action: 'poll', since: subLease.json.cursor });
    const stAfterLeaseExp = await mcp.callTool('app_events', { action: 'status' });
    const subReAfterExp = await mcp.callTool('app_events', { action: 'subscribe', kinds: ['window_opened'] });
    await fixB.sendAndWait('open ReSubWin|normal');
    await sleep(250);
    const pollReAfterExp = await mcp.callTool('app_events', { action: 'poll', since: subReAfterExp.json.cursor });

    // Keep desktop subscription active and verify EOF exits cleanly with code=0 without kill()
    const eofExit = await mcp.closeAndWaitExit(5000);

    await fixA.close();
    await fixB.close();

    // 8. Fault injections (SYNTHETIC_FAULT_INJECTION) for Group E & F
    const fixInj = startV063Fixture('V063InjFix', false);
    const infoInj = await fixInj.ready();

    // E1: watcher registration failure -> rollback
    const failWatchMcp = new McpClient(candidateExe, { ORCA_UIA_TEST_INJECT_DESKTOP_WATCHER_FAIL: '1' });
    await failWatchMcp.initialize();
    await failWatchMcp.callTool('app_attach', { pid: infoInj.pid });
    const failWatchSub = await failWatchMcp.callTool('app_events', {
      action: 'subscribe',
      window: { pid: infoInj.pid },
      kinds: ['structure', 'window_opened'],
    });
    const failWatchStatus = await failWatchMcp.callTool('app_events', { action: 'status' });
    await failWatchMcp.close();

    // E2: cleanup failure -> EVENTS_CLEANUP_FAILED + refuse re-subscribe
    const failCleanMcp = new McpClient(candidateExe, { ORCA_UIA_TEST_INJECT_DESKTOP_CLEANUP_FAIL: '1' });
    await failCleanMcp.initialize();
    await failCleanMcp.callTool('app_attach', { pid: infoInj.pid });
    const subClean = await failCleanMcp.callTool('app_events', { action: 'subscribe', kinds: ['window_opened'] });
    const unsubClean = await failCleanMcp.callTool('app_events', { action: 'unsubscribe', subscription_id: subClean.json.subscription_id });
    const reSubAfterCleanFail = await failCleanMcp.callTool('app_events', { action: 'subscribe', kinds: ['window_opened'] });
    await failCleanMcp.close();

    // E3: queue limit = 1 with busy main STA -> deterministic EVENTS_CURSOR_STALE
    const staleMcp = new McpClient(candidateExe, { ORCA_UIA_TEST_DESKTOP_QUEUE_LIMIT: '1' });
    await staleMcp.initialize();
    await staleMcp.callTool('app_attach', { pid: infoInj.pid });
    const subStale = await staleMcp.callTool('app_events', { action: 'subscribe', kinds: ['window_opened'] });
    const staleBusy = staleMcp.callTool('app_warmup', { min_nodes: 999999, timeout_ms: 350 });
    await sleep(20);
    await fixInj.sendAndWait('open StaleWin_1|normal');
    await fixInj.sendAndWait('open StaleWin_2|normal');
    await fixInj.sendAndWait('open StaleWin_3|normal');
    await staleBusy;
    await sleep(150);
    const pollStale = await staleMcp.callTool('app_events', { action: 'poll', since: subStale.json.cursor });
    await staleMcp.close();

    // E4: mixed page (small property event + >512B window_opened event) -> partial page, cursor stays before oversized item, replay with larger max_bytes gets same seq
    const mixPageMcp = new McpClient(candidateExe);
    await mixPageMcp.initialize();
    await mixPageMcp.callTool('app_attach', { pid: infoInj.pid });
    const subMixPage = await mixPageMcp.callTool('app_events', {
      action: 'subscribe',
      window: { pid: infoInj.pid },
      kinds: ['property', 'window_opened'],
      debounce_ms: 20,
    });
    await mixPageMcp.callTool('app_act', { action: 'click', type: 'Button', name: 'DupBtn', anchor: 'GroupB' });
    await sleep(120);
    await fixInj.sendAndWait('open_many_children LargeWin|15');
    await sleep(250);
    const mixPage1 = await mixPageMcp.callTool('app_events', { action: 'poll', since: subMixPage.json.cursor, max_bytes: 512 });
    const mixPage2Fail = !mixPage1.isError ? await mixPageMcp.callTool('app_events', { action: 'poll', since: mixPage1.json.cursor, max_bytes: 512 }) : { isError: true };
    const mixPage2Replay = !mixPage1.isError ? await mixPageMcp.callTool('app_events', { action: 'poll', since: mixPage1.json.cursor, max_bytes: 16384 }) : { isError: true };
    await mixPageMcp.close();

    // E5: watcher startup timeout -> EVENTS_WATCHER_FAILED, RPC still responds, no duplicate registration
    const startTimeoutMcp = new McpClient(candidateExe, {
      ORCA_UIA_TEST_DESKTOP_WATCHER_TIMEOUT_MS: '150',
      ORCA_UIA_TEST_INJECT_DESKTOP_WATCHER_DELAY_MS: '1200',
    });
    await startTimeoutMcp.initialize();
    await startTimeoutMcp.callTool('app_attach', { pid: infoInj.pid });
    const startTimeoutSub1 = await startTimeoutMcp.callTool('app_events', { action: 'subscribe', kinds: ['window_opened'] });
    const startTimeoutStatus = await startTimeoutMcp.callTool('app_events', { action: 'status' });
    const startTimeoutSub2 = await startTimeoutMcp.callTool('app_events', { action: 'subscribe', kinds: ['window_opened'] });
    await startTimeoutMcp.close();

    // E6: watcher cleanup timeout -> EVENTS_CLEANUP_FAILED, RPC still responds, no duplicate registration
    const cleanTimeoutMcp = new McpClient(candidateExe, {
      ORCA_UIA_TEST_DESKTOP_CLEANUP_TIMEOUT_MS: '150',
      ORCA_UIA_TEST_INJECT_DESKTOP_CLEANUP_DELAY_MS: '450',
    });
    await cleanTimeoutMcp.initialize();
    await cleanTimeoutMcp.callTool('app_attach', { pid: infoInj.pid });
    const cleanTimeoutSub1 = await cleanTimeoutMcp.callTool('app_events', { action: 'subscribe', kinds: ['window_opened'] });
    const cleanTimeoutUnsub = await cleanTimeoutMcp.callTool('app_events', { action: 'unsubscribe', subscription_id: cleanTimeoutSub1.json.subscription_id });
    const cleanTimeoutStatus = await cleanTimeoutMcp.callTool('app_events', { action: 'status' });
    const cleanTimeoutSub2 = await cleanTimeoutMcp.callTool('app_events', { action: 'subscribe', kinds: ['window_opened'] });
    await cleanTimeoutMcp.close();

    // F1: unknown visual state & scan fail (SYNTHETIC_FAULT_INJECTION)
    const unkMcp = new McpClient(candidateExe, { ORCA_UIA_TEST_INJECT_WINDOW_VISUAL_STATE_FAIL: '1' });
    await unkMcp.initialize();
    await unkMcp.callTool('app_attach', { pid: infoInj.pid });
    const subUnk = await unkMcp.callTool('app_events', { action: 'subscribe', kinds: ['window_opened'] });
    await fixInj.sendAndWait('open UnkVisWin|normal');
    await sleep(250);
    const pollUnk = await unkMcp.callTool('app_events', { action: 'poll', since: subUnk.json.cursor });
    await unkMcp.close();

    const scanFailMcp = new McpClient(candidateExe, { ORCA_UIA_TEST_INJECT_WINDOW_SCAN_FAIL: '1' });
    await scanFailMcp.initialize();
    await scanFailMcp.callTool('app_attach', { pid: infoInj.pid });
    const subScanFail = await scanFailMcp.callTool('app_events', { action: 'subscribe', kinds: ['window_opened'] });
    await fixInj.sendAndWait('open ScanFailWin|normal');
    await sleep(250);
    const pollScanFail = await scanFailMcp.callTool('app_events', { action: 'poll', since: subScanFail.json.cursor });
    await scanFailMcp.close();

    await fixInj.close();

    const a1Titles1 = (pollA1.json?.events || []).map((e) => e.window?.title);
    const a2Titles1 = (pollA2.json?.events || []).map((e) => e.window?.title);
    const a1Titles2 = (pollA1_2.json?.events || []).map((e) => e.window?.title);
    const bTitles2 = (pollB_2.json?.events || []).map((e) => e.window?.title);
    const mixedTitles = (pollMixedAfter.json?.events || []).map((e) => e.window?.title);

    const groupD = {
      evidenceType: 'real_uia',
      noAttachError: noAttachSub.json?.error,
      defWatcherIdle: statusDef.json?.desktop_watcher?.active === false && statusDef.json?.desktop_watcher?.subscribers === 0 && statusDef.json?.desktop_watcher?.registered_handlers === 0,
      sharedStatus: stShared.json?.desktop_watcher,
      sharedGlobalHandlers: stShared.json?.registered_handlers,
      a1SawWinA1Only: a1Titles1.includes('WinA_1') && !a1Titles1.includes('WinB_1'),
      a2SawWinA1Only: a2Titles1.includes('WinA_1') && !a2Titles1.includes('WinB_1'),
      lateSubBNoOldEvents: (pollB_early.json?.events || []).length === 0,
      a1SawWinA2Only: a1Titles2.includes('WinA_2') && !a1Titles2.includes('WinB_2'),
      bSawWinB2Only: bTitles2.includes('WinB_2') && !bTitles2.includes('WinA_2'),
      mixedSubtreeZeroAfterClose: stAfterChildClose.json?.registered_handlers === 0,
      mixedStillReceivesDesktop: mixedTitles.includes('AfterMixedClose'),
      lastUnsubRemoved1: unsubMixed.json?.removed_handlers === 1 && unsubA1.json?.removed_handlers === 0,
      idleAfterUnsub: stIdle.json?.active_subscriptions === 0 && stIdle.json?.registered_handlers === 0 && stIdle.json?.desktop_watcher?.active === false,
      leaseExpiredError: pollLeaseExp.json?.error,
      watcherIdleAfterLeaseExp: stAfterLeaseExp.json?.desktop_watcher?.active === false && stAfterLeaseExp.json?.desktop_watcher?.subscribers === 0,
      reSubAfterExpReceives: !subReAfterExp.isError && (pollReAfterExp.json?.events || []).some((e) => e.window?.title === 'ReSubWin'),
      eofCleanExit: eofExit.exited === true && eofExit.code === 0,
    };
    groupD.passed =
      groupD.noAttachError === 'NOT_ATTACHED' &&
      groupD.defWatcherIdle &&
      groupD.sharedStatus?.active === true &&
      groupD.sharedStatus?.subscribers === 2 &&
      groupD.sharedStatus?.registered_handlers === 1 &&
      groupD.sharedGlobalHandlers === 1 &&
      groupD.a1SawWinA1Only &&
      groupD.a2SawWinA1Only &&
      groupD.lateSubBNoOldEvents &&
      groupD.a1SawWinA2Only &&
      groupD.bSawWinB2Only &&
      groupD.mixedSubtreeZeroAfterClose &&
      groupD.mixedStillReceivesDesktop &&
      groupD.lastUnsubRemoved1 &&
      groupD.idleAfterUnsub &&
      groupD.leaseExpiredError === 'EVENTS_LEASE_EXPIRED' &&
      groupD.watcherIdleAfterLeaseExp &&
      groupD.reSubAfterExpReceives &&
      groupD.eofCleanExit;
    results.groups.D_native_window_opened = groupD;

    const groupE = {
      evidenceType: 'real_uia_plus_synthetic_fault_injection',
      sinceHasWindowOpened: (sinceA2_2.json?.changes || []).some((c) => c.kind === 'window_opened'),
      pollAndSinceSameSeq: JSON.stringify((pollA2_2.json?.events || []).map((e) => e.seq)) === JSON.stringify((sinceA2_2.json?.changes || []).map((c) => c.seq)),
      maxBytes512Error: poll512.json?.error,
      replaySucceeded: !replayA2.isError && (replayA2.json?.events || []).length > 0,
      mixedPageFirstOk: !mixPage1.isError && mixPage1.json?.events?.length === 1 && mixPage1.json?.events?.[0]?.kind === 'property' && mixPage1.json?.has_more === true,
      mixedPageSecondTooBigError: mixPage2Fail.json?.error,
      mixedPageReplayOk: !mixPage2Replay.isError && mixPage2Replay.json?.events?.[0]?.seq === (mixPage1.json?.events?.[0]?.seq ?? 0) + 1 && (mixPage2Replay.json?.events || []).some((e) => e.window?.title === 'LargeWin'),
      syntheticFaultInjections: {
        watcherFailError: failWatchSub.json?.error,
        watcherFailRolledBack: failWatchStatus.json?.active_subscriptions === 0 && failWatchStatus.json?.registered_handlers === 0,
        cleanupFailError: unsubClean.json?.error,
        cleanupFailBlocksResub: reSubAfterCleanFail.json?.error === 'EVENTS_CLEANUP_FAILED',
        queueOverflowStaleError: pollStale.json?.error,
        startTimeoutError: startTimeoutSub1.json?.error,
        startTimeoutRpcResponds: !startTimeoutStatus.isError,
        startTimeoutBlocksDup: startTimeoutSub2.json?.error === 'EVENTS_CLEANUP_FAILED',
        cleanupTimeoutError: cleanTimeoutUnsub.json?.error,
        cleanupTimeoutRpcResponds: !cleanTimeoutStatus.isError,
        cleanupTimeoutBlocksDup: cleanTimeoutSub2.json?.error === 'EVENTS_CLEANUP_FAILED',
      },
    };
    groupE.passed =
      groupE.sinceHasWindowOpened &&
      groupE.pollAndSinceSameSeq &&
      groupE.maxBytes512Error === 'EVENTS_MAX_BYTES' &&
      groupE.replaySucceeded &&
      groupE.mixedPageFirstOk &&
      groupE.mixedPageSecondTooBigError === 'EVENTS_MAX_BYTES' &&
      groupE.mixedPageReplayOk &&
      groupE.syntheticFaultInjections.watcherFailError === 'EVENTS_WATCHER_FAILED' &&
      groupE.syntheticFaultInjections.watcherFailRolledBack &&
      groupE.syntheticFaultInjections.cleanupFailError === 'EVENTS_CLEANUP_FAILED' &&
      groupE.syntheticFaultInjections.cleanupFailBlocksResub &&
      groupE.syntheticFaultInjections.queueOverflowStaleError === 'EVENTS_CURSOR_STALE' &&
      groupE.syntheticFaultInjections.startTimeoutError === 'EVENTS_WATCHER_FAILED' &&
      groupE.syntheticFaultInjections.startTimeoutRpcResponds &&
      groupE.syntheticFaultInjections.startTimeoutBlocksDup &&
      groupE.syntheticFaultInjections.cleanupTimeoutError === 'EVENTS_CLEANUP_FAILED' &&
      groupE.syntheticFaultInjections.cleanupTimeoutRpcResponds &&
      groupE.syntheticFaultInjections.cleanupTimeoutBlocksDup;
    results.groups.E_pagination_and_errors = groupE;

    const normalEvt = (pollB_2.json?.events || []).find((e) => e.window?.title === 'WinB_2');
    const normalSkel = normalEvt?.change?.snapshot || '';
    const normalSkelLines = normalSkel.split('\n');
    const manyEvt = (pollB_states.json?.events || []).find((e) => e.window?.title === 'Many35');
    const manySkelLines = (manyEvt?.change?.snapshot || '').split('\n');
    const minEvt = (pollB_states.json?.events || []).find((e) => e.window?.title === 'MinWin');
    const offEvt = (pollB_states.json?.events || []).find((e) => e.window?.title === 'OffWin');
    const raceEvt = (pollB_states.json?.events || []).find((e) => e.window?.title === 'RaceWin');
    const busyTitles = (pollB_busy.json?.events || []).map((e) => e.window?.title);
    const unkEvt = (pollUnk.json?.events || []).find((e) => e.window?.title === 'UnkVisWin');
    const scanFailEvt = (pollScanFail.json?.events || []).find((e) => e.window?.title === 'ScanFailWin');

    const groupF = {
      evidenceType: 'real_uia_plus_synthetic_fault_injection',
      normalNodeNull: normalEvt?.node === null,
      normalUnmatchedZero: pollB_2.json?.unmatched === 0,
      normalVisualState: normalEvt?.change?.visual_state,
      normalMinimized: normalEvt?.change?.minimized,
      normalSkelLineCount: normalSkelLines.length,
      normalSkelNoPrefix: !normalSkelLines.some((l) => /^\s*[ew]\d+\s/.test(l)),
      many35CappedAt30: manySkelLines.length === 30 && !manySkelLines.some((l) => /^\s*[ew]\d+\s/.test(l)),
      minVisualState: minEvt?.change?.visual_state,
      minMinimized: minEvt?.change?.minimized,
      minSnapshotNull: minEvt?.change?.snapshot === null && minEvt?.change?.snapshot_error === null,
      offscreenFiltered: !offEvt,
      racePreserved: !!raceEvt && raceEvt?.change?.snapshot === null && raceEvt?.change?.snapshot_error === 'window_unavailable',
      racePayload: raceEvt ?? null,
      busyAll3Arrived: ['BusyWin_1', 'BusyWin_2', 'BusyWin_3'].every((t) => busyTitles.includes(t)),
      syntheticFaultInjections: {
        unknownVisualState: unkEvt?.change?.visual_state,
        unknownMinimized: unkEvt?.change?.minimized,
        unknownStillScanned: typeof unkEvt?.change?.snapshot === 'string' && unkEvt.change.snapshot.length > 0,
        scanFailError: scanFailEvt?.change?.snapshot_error,
        scanFailSnapshotNull: scanFailEvt?.change?.snapshot === null,
      },
    };
    groupF.passed =
      groupF.normalNodeNull &&
      groupF.normalUnmatchedZero &&
      groupF.normalVisualState === 'not_minimized' &&
      groupF.normalMinimized === false &&
      groupF.normalSkelLineCount >= 2 &&
      groupF.normalSkelLineCount <= 30 &&
      groupF.normalSkelNoPrefix &&
      groupF.many35CappedAt30 &&
      groupF.minVisualState === 'minimized' &&
      groupF.minMinimized === true &&
      groupF.minSnapshotNull &&
      groupF.offscreenFiltered &&
      groupF.racePreserved &&
      groupF.busyAll3Arrived &&
      groupF.syntheticFaultInjections.unknownVisualState === 'unknown' &&
      groupF.syntheticFaultInjections.unknownMinimized === null &&
      groupF.syntheticFaultInjections.unknownStillScanned &&
      groupF.syntheticFaultInjections.scanFailError === 'scan_failed' &&
      groupF.syntheticFaultInjections.scanFailSnapshotNull;
    results.groups.F_skeleton_and_isolation = groupF;
  }

  results.overallPassed = Object.values(results.groups).every((g) => g.passed);
  results.finishedAt = new Date().toISOString();
  return results;
}

async function main() {
  const args = parseArgs(process.argv);
  const baselineExe = args['baseline-exe'] || null;
  const candidateExe = args['candidate-exe'] || null;
  const outDir = args.out || '.';
  fs.mkdirSync(outDir, { recursive: true });

  if (args['v063-only']) {
    if (!candidateExe) throw new Error('--candidate-exe is required with --v063-only');
    const v063Out = path.join(outDir, 'v063-report.json');
    const v063Report = await runV063Suite(baselineExe, candidateExe);
    fs.writeFileSync(v063Out, JSON.stringify(v063Report, null, 2), 'utf8');
    console.log(`[v063] Report written to ${v063Out}`);
    for (const [k, v] of Object.entries(v063Report.groups)) {
      console.log(`[v063] Group ${k}: passed=${v.passed}`);
    }
    console.log(`[v063] OVERALL PASSED: ${v063Report.overallPassed}`);
    if (!v063Report.overallPassed) process.exitCode = 1;
    return;
  }

  const cycles = Number(args.cycles ?? 10);
  const cooldownMs = Number(args['cooldown-ms'] ?? 30000);
  const sampleMs = Number(args['sample-ms'] ?? 1000);
  const warmupMs = Number(args['warmup-ms'] ?? 30000);
  const pairsCount = Number(args.pairs ?? 4);
  const stormCount = Number(args.storm ?? 500);
  const stormWindows = Number(args['storm-windows'] ?? 10);

  const outPath = path.join(outDir, 'handles-report.json');

  const opts = { cycles, cooldownMs, sampleMs, warmupMs, pairsCount, stormCount, stormWindows };
  const pairOrders = ['A0->cand', 'cand->A0', 'cand->A0', 'A0->cand'];

  const report = {
    startedAt: new Date().toISOString(),
    opts,
    binaries: {
      baselineExe,
      baselineExeSha256: sha256File(baselineExe),
      baselineDllSha256: baselineExe ? sha256File(path.join(path.dirname(baselineExe), 'orca-uia.dll')) : null,
      candidateExe,
      candidateExeSha256: sha256File(candidateExe),
      candidateDllSha256: candidateExe ? sha256File(path.join(path.dirname(candidateExe), 'orca-uia.dll')) : null,
    },
    pairs: [],
    eventStorm: null,
    killWindows: null,
    edgeAndProtocol: null,
    summary: null,
  };

  if (baselineExe && candidateExe && pairsCount > 0) {
    for (let p = 1; p <= pairsCount; p++) {
      const order = pairOrders[(p - 1) % pairOrders.length];
      console.log(`[A1] === Pair ${p}/${pairsCount} (${order}) ===`);
      let a0, cand;
      if (order === 'A0->cand') {
        a0 = await runSingleBinaryRegression(`p${p}_A0`, baselineExe, opts);
        console.log(`[A1] Pair ${p} A0: B0=${a0.B0}(span=${a0.b0Span}) W0=${a0.W0}(span=${a0.w0Span}) P=${a0.P} passedR1=${a0.passedR1} (${a0.passedCycles}/${cycles})`);
        cand = await runSingleBinaryRegression(`p${p}_cand`, candidateExe, opts);
        console.log(`[A1] Pair ${p} Cand: B0=${cand.B0}(span=${cand.b0Span}) W0=${cand.W0}(span=${cand.w0Span}) P=${cand.P} passedR1=${cand.passedR1} (${cand.passedCycles}/${cycles})`);
      } else {
        cand = await runSingleBinaryRegression(`p${p}_cand`, candidateExe, opts);
        console.log(`[A1] Pair ${p} Cand: B0=${cand.B0}(span=${cand.b0Span}) W0=${cand.W0}(span=${cand.w0Span}) P=${cand.P} passedR1=${cand.passedR1} (${cand.passedCycles}/${cycles})`);
        a0 = await runSingleBinaryRegression(`p${p}_A0`, baselineExe, opts);
        console.log(`[A1] Pair ${p} A0: B0=${a0.B0}(span=${a0.b0Span}) W0=${a0.W0}(span=${a0.w0Span}) P=${a0.P} passedR1=${a0.passedR1} (${a0.passedCycles}/${cycles})`);
      }
      const evaluation = evaluatePair(p, order, a0, cand);
      console.log(`[A1] Pair ${p} eval: valid=${evaluation.pairValid} passed=${evaluation.pairPassed} dW0=${evaluation.dW0} dW0Cost=${evaluation.dW0Cost} dP=${evaluation.tailPlateauDiff.dP} dPCost=${evaluation.tailPlateauDiff.dPCost} firstExceed=${evaluation.firstExceedingCycle}`);
      report.pairs.push({ evaluation, baseline: a0, candidate: cand });
      fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
    }
  } else if (candidateExe) {
    console.log(`[A1] Running standalone candidate: ${candidateExe}`);
    const cand = await runSingleBinaryRegression('cand_only', candidateExe, opts);
    report.pairs.push({ evaluation: { pairValid: true, pairPassed: cand.passedR1 }, baseline: null, candidate: cand });
  }

  if (candidateExe && stormCount > 0) {
    console.log(`[A1] === Scenario 4a: Event Storm (>=${stormCount} events) ===`);
    const baseStorm = baselineExe ? await runEventStormScenario('A0', baselineExe, opts) : null;
    const candStorm = await runEventStormScenario('cand', candidateExe, opts);
    const stormVsBaseOk = !baseStorm || (
      candStorm.delta_handles_vs_W0 - baseStorm.delta_handles_vs_W0 <= HANDLE_BAND &&
      candStorm.delta_priv_vs_W0 - baseStorm.delta_priv_vs_W0 <= PRIV_LIMIT_BYTES &&
      candStorm.cooldownTail3.medianPrivateBytes - baseStorm.cooldownTail3.medianPrivateBytes <= PRIV_LIMIT_BYTES &&
      candStorm.delta_threads_vs_W0 - baseStorm.delta_threads_vs_W0 <= THR_LIMIT
    );
    report.eventStorm = {
      baseline: baseStorm,
      candidate: candStorm,
      stormVsBaseOk,
      passed: candStorm.passed && stormVsBaseOk,
    };
    console.log(`[A1] Event Storm cand: raw=${candStorm.raw_events} obs=${candStorm.observed_events} dH=${candStorm.delta_handles_vs_W0} hSlope=${candStorm.handleSlopePerSec.toFixed(4)}/s privSlope=${(candStorm.privSlopeBytesPerSec / 1024).toFixed(2)}KB/s passed=${report.eventStorm.passed}`);
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
  }

  if (candidateExe && stormWindows > 0) {
    console.log(`[A1] === Scenario 4b: Kill Windows (${stormWindows} windows) ===`);
    const baseKill = baselineExe ? await runKillWindowsScenario('A0', baselineExe, opts) : null;
    const candKill = await runKillWindowsScenario('cand', candidateExe, opts);
    const slopeVsBaseOk = !baseKill || (
      candKill.handleSlopePerWindow <= baseKill.handleSlopePerWindow + 0.5 &&
      candKill.privSlopeBytesPerWindow <= baseKill.privSlopeBytesPerWindow + 512 * 1024
    );
    report.killWindows = {
      baseline: baseKill,
      candidate: candKill,
      slopeVsBaseOk,
      passed: candKill.passed && slopeVsBaseOk,
    };
    console.log(`[A1] Kill Windows cand: goneOk=${candKill.allTargetGoneOk} hSlope=${candKill.handleSlopePerWindow.toFixed(3)}/win (base=${baseKill ? baseKill.handleSlopePerWindow.toFixed(3) : 'n/a'}) privSlope=${(candKill.privSlopeBytesPerWindow / 1024).toFixed(1)}KB/win passed=${report.killWindows.passed}`);
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
  }

  if (candidateExe) {
    console.log('[A1] === Scenario 4c: Edge & Protocol Compatibility ===');
    report.edgeAndProtocol = await runEdgeAndProtocolChecks(baselineExe, candidateExe);
    console.log('[A1] Edge & protocol:', JSON.stringify(report.edgeAndProtocol));
  }

  const allPairsPassed = report.pairs.length > 0 && report.pairs.every((p) => p.evaluation.pairPassed);
  const stormPassed = !report.eventStorm || report.eventStorm.passed;
  const killPassed = !report.killWindows || report.killWindows.passed;
  const edgePassed = !report.edgeAndProtocol || report.edgeAndProtocol.allPassed;
  const overallPassed = allPairsPassed && stormPassed && killPassed && edgePassed;

  report.summary = {
    overallPassed,
    allPairsPassed,
    stormPassed,
    killPassed,
    edgePassed,
    pairSummaries: report.pairs.map((p) => ({
      pairIndex: p.evaluation.pairIndex,
      order: p.evaluation.order,
      pairValid: p.evaluation.pairValid,
      pairPassed: p.evaluation.pairPassed,
      a0_W0_minus_B0: p.evaluation.a0_W0_minus_B0,
      cand_W0_minus_B0: p.evaluation.cand_W0_minus_B0,
      dW0: p.evaluation.dW0,
      dW0Cost: p.evaluation.dW0Cost,
      dP: p.evaluation.tailPlateauDiff?.dP,
      dPCost: p.evaluation.tailPlateauDiff?.dPCost,
      dPriv_W0: p.evaluation.dPriv_W0,
      dThr_W0: p.evaluation.dThr_W0,
      firstExceedingCycle: p.evaluation.firstExceedingCycle,
    })),
  };

  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2), 'utf8');
  console.log(`[A1] Report written to ${outPath}`);
  console.log(`[A1] OVERALL PASSED: ${overallPassed}`);

  if (!overallPassed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
