// @aiep unified-local-event-log-plan#feature/stats
const crypto = require('crypto');
const { scanEventWindow } = require('./EventQuery.js');
const {
  normalizeTokenOutputMinChars,
  DEFAULT_DIAGNOSTICS_TOKEN_OUTPUT_MIN_CHARS,
} = require('./CommandTelemetry.js');

const MAX_QUANTILE_SAMPLES = 2048;
const MAX_LIFECYCLE_ENTRIES = 2048;
const MAX_COMMAND_GROUPS = 64;
const MAX_LARGE_OUTPUT_TOP_EVENTS = 10;
const MAX_PERFORMANCE_TOP_EVENTS = 10;
const LIFECYCLE_BLOOM_BITS = 1048576;
const LIFECYCLE_BLOOM_HASHES = 4;
const COMPLEX_DOC_SUBCOMMANDS = new Set(['create', 'update', 'split-section', 'closeout']);
const ERROR_OUTCOMES = new Set(['usage_error', 'environment_error', 'internal_error']);
const USAGE_ERROR_UNKNOWN_FINGERPRINT = 'unknown';

class FixedBloom {
  constructor(bitSize = LIFECYCLE_BLOOM_BITS, hashCount = LIFECYCLE_BLOOM_HASHES) {
    this.bitSize = bitSize;
    this.hashCount = hashCount;
    this.bits = new Uint8Array(Math.ceil(bitSize / 8));
    this.inserted = 0;
  }

  indexes(value) {
    const digest = crypto.createHash('sha256').update(String(value)).digest();
    return Array.from({ length: this.hashCount }, (_, index) => digest.readUInt32BE(index * 4) % this.bitSize);
  }

  add(value) {
    for (const index of this.indexes(value)) this.bits[index >>> 3] |= 1 << (index & 7);
    this.inserted += 1;
  }

  has(value) {
    return this.indexes(value).every((index) => (this.bits[index >>> 3] & (1 << (index & 7))) !== 0);
  }

  estimatedFalsePositiveRate() {
    return Number(((1 - Math.exp((-this.hashCount * this.inserted) / this.bitSize)) ** this.hashCount).toFixed(8));
  }
}

class BottomKQuantiles {
  constructor(capacity = MAX_QUANTILE_SAMPLES) {
    this.capacity = capacity;
    this.count = 0;
    this.sum = 0;
    this.min = null;
    this.max = null;
    this.heap = [];
  }

  add(value, identity) {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) return;
    this.count += 1;
    this.sum += number;
    this.min = this.min === null ? number : Math.min(this.min, number);
    this.max = this.max === null ? number : Math.max(this.max, number);
    const item = { number, identity: String(identity), score: crypto.createHash('sha256').update(String(identity)).digest('hex') };
    if (this.heap.length < this.capacity) {
      this.heap.push(item);
      this.bubbleUp(this.heap.length - 1);
    } else if (compareSample(item, this.heap[0]) < 0) {
      this.heap[0] = item;
      this.bubbleDown(0);
    }
  }

  bubbleUp(index) {
    while (index > 0) {
      const parent = (index - 1) >>> 1;
      if (compareSample(this.heap[parent], this.heap[index]) >= 0) break;
      [this.heap[parent], this.heap[index]] = [this.heap[index], this.heap[parent]];
      index = parent;
    }
  }

  bubbleDown(index) {
    while (true) {
      const left = index * 2 + 1;
      const right = left + 1;
      let largest = index;
      if (left < this.heap.length && compareSample(this.heap[left], this.heap[largest]) > 0) largest = left;
      if (right < this.heap.length && compareSample(this.heap[right], this.heap[largest]) > 0) largest = right;
      if (largest === index) return;
      [this.heap[index], this.heap[largest]] = [this.heap[largest], this.heap[index]];
      index = largest;
    }
  }

  summary() {
    const sorted = this.heap.map((item) => item.number).sort((left, right) => left - right);
    return {
      count: this.count,
      sampleSize: sorted.length,
      sampleLimit: this.capacity,
      approximate: this.count > this.capacity,
      min: this.min,
      max: this.max,
      avg: this.count > 0 ? Number((this.sum / this.count).toFixed(6)) : null,
      p50: percentile(sorted, 0.5),
      p95: percentile(sorted, 0.95),
      p99: percentile(sorted, 0.99),
      definition: 'min/max/avg 为精确流式值；p50/p95/p99 使用按 projectId+invocationId+eventId SHA-256 排序的确定性 bottom-k 固定样本',
    };
  }
}

function compareSample(left, right) {
  return left.score.localeCompare(right.score) || left.identity.localeCompare(right.identity);
}

function percentile(sorted, quantile) {
  return sorted.length === 0 ? null : sorted[Math.max(0, Math.ceil(sorted.length * quantile) - 1)];
}

function ratio(numerator, denominator) {
  return { numerator, denominator, rate: denominator > 0 ? Number((Math.min(numerator, denominator) / denominator).toFixed(6)) : null };
}

function increment(map, key) {
  const name = String(key || 'unknown');
  const bucket = map.has(name) || map.size < MAX_COMMAND_GROUPS ? name : 'other';
  map.set(bucket, (map.get(bucket) || 0) + 1);
}

function count(map, key) {
  return map.get(String(key || 'unknown')) || 0;
}

function quantilesFor(map, key) {
  const name = key === undefined || key === null || key === '' ? 'unknown' : String(key);
  const bucket = map.has(name) || map.size < MAX_COMMAND_GROUPS ? name : 'other';
  if (!map.has(bucket)) map.set(bucket, new BottomKQuantiles());
  return map.get(bucket);
}

function sortedEntries(map, convert) {
  return [...map.entries()].sort(([left], [right]) => left.localeCompare(right)).map(convert);
}

function summarizeBooleanKey(raw) {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return raw;
}

function largeOutputEntryFor(map, key) {
  const name = String(key || 'unknown');
  const bucket = map.has(name) || map.size < MAX_COMMAND_GROUPS ? name : 'other';
  if (!map.has(bucket)) {
    map.set(bucket, { count: 0, totalChars: 0, estimatedTokens: 0 });
  }
  return map.get(bucket);
}

function compareLargeOutputEvent(left, right) {
  return right.totalChars - left.totalChars
    || right.estimatedTokens - left.estimatedTokens
    || left.timestamp.localeCompare(right.timestamp)
    || left.eventId.localeCompare(right.eventId);
}

function recordLargeOutputEvent(topEvents, candidate) {
  let low = 0;
  let high = topEvents.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareLargeOutputEvent(topEvents[middle], candidate) <= 0) low = middle + 1;
    else high = middle;
  }
  topEvents.splice(low, 0, candidate);
  if (topEvents.length > MAX_LARGE_OUTPUT_TOP_EVENTS) topEvents.pop();
}

function compareDurationEvent(left, right) {
  return right.durationMs - left.durationMs
    || left.timestamp.localeCompare(right.timestamp)
    || left.eventId.localeCompare(right.eventId);
}

function recordDurationEvent(topEvents, candidate) {
  let low = 0;
  let high = topEvents.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compareDurationEvent(topEvents[middle], candidate) <= 0) low = middle + 1;
    else high = middle;
  }
  topEvents.splice(low, 0, candidate);
  if (topEvents.length > MAX_PERFORMANCE_TOP_EVENTS) topEvents.pop();
}

async function buildEventStats(options = {}) {
  const excludedInvocationId = String(options.excludeInvocationId || '');
  const active = new Map();
  const completed = new Map();
  const pendingFinished = new Map();
  const evictedActive = new FixedBloom();
  const evictedCompleted = new FixedBloom();
  const evictedPendingFinished = new FixedBloom();
  const resolvedCapacity = new FixedBloom();
  const startedByCommand = new Map();
  const durationBySource = new Map();
  const durationByPackaged = new Map();
  const durationBySubcommand = new Map();
  const durationByCommand = new Map();
  const auditDurationBySource = new Map();
  const auditDurationByPackaged = new Map();
  const auditDurationBySubcommand = new Map();
  const gateDurationBySubcommand = new Map();
  const finishedByCommand = new Map();
  const finishedBySubcommand = new Map();
  const errorByCommand = new Map();
  const errorBySubcommand = new Map();
  const errorByDiagnosticCode = new Map();
  const docCommandFailed = {
    total: 0,
    bySubcommand: new Map(),
    byFingerprint: new Map(),
  };
  const usageError = {
    total: 0,
    bySource: new Map(),
    byFingerprint: new Map(),
  };
  const performanceSlowestEvents = [];
  const hierarchySlowEvents = [];
  const durations = new BottomKQuantiles();
  const totals = { started: 0, finished: 0, incomplete: 0 };
  const parse = { accepted: 0, rejected: 0, unknown: 0 };
  const outcomes = { errors: 0, findings: 0, governanceBlocked: 0 };
  const complex = { eligibleStarted: 0, eligibleFinished: 0, acceptedSuccess: 0, rejected: 0, unknown: 0, acceptedNonSuccess: 0, unrecognizedSubcommand: 0, capacityUnknown: 0 };
  const largeOutput = {
    thresholdChars: normalizeTokenOutputMinChars(
      options.tokenOutputMinChars,
      DEFAULT_DIAGNOSTICS_TOKEN_OUTPUT_MIN_CHARS,
    ),
    count: 0,
    totalChars: 0,
    estimatedTokens: 0,
    byCommand: new Map(),
    bySubcommand: new Map(),
    topEvents: [],
  };
  const lifecycle = {
    duplicateStarted: 0, duplicateFinished: 0, orphanFinished: 0,
    activeEvicted: 0, completedEvicted: 0, pendingFinishedEvicted: 0, peakEntries: 0,
    skippedDueToCapacity: 0, unknown: 0, completionUnknown: 0, capacityRecovered: 0,
  };
  let excludedCurrentInvocationEvents = 0;

  const observePeak = () => {
    lifecycle.peakEntries = Math.max(lifecycle.peakEntries, active.size + completed.size + pendingFinished.size);
    if (typeof options.onLifecycleStatePeak === 'function') options.onLifecycleStatePeak(lifecycle.peakEntries);
  };
  const boundedSet = (map, key, value, counter) => {
    let evicted = null;
    if (!map.has(key) && map.size >= MAX_LIFECYCLE_ENTRIES) {
      const oldest = map.keys().next().value;
      evicted = { key: oldest, value: map.get(oldest) };
      map.delete(oldest);
      lifecycle[counter] += 1;
    }
    map.set(key, value);
    observePeak();
    return evicted;
  };
  const rememberCompleted = (key) => {
    const evicted = boundedSet(completed, key, true, 'completedEvicted');
    if (evicted) evictedCompleted.add(evicted.key);
  };
  const rememberActive = (key, started) => {
    const evicted = boundedSet(active, key, started, 'activeEvicted');
    if (!evicted) return;
    evictedActive.add(evicted.key);
    lifecycle.skippedDueToCapacity += 1;
    lifecycle.unknown += 1;
    lifecycle.completionUnknown += 1;
    if (evicted.value.complexEligible) {
      complex.eligibleStarted -= 1;
      complex.capacityUnknown += 1;
    }
  };
  const rememberPendingFinished = (key, event) => {
    const evicted = boundedSet(pendingFinished, key, event, 'pendingFinishedEvicted');
    if (!evicted) return;
    evictedPendingFinished.add(evicted.key);
    lifecycle.skippedDueToCapacity += 1;
    lifecycle.unknown += 1;
  };
  const recordStarted = (event, key) => {
    if (active.has(key) || completed.has(key)) {
      lifecycle.duplicateStarted += 1;
      return null;
    }
    totals.started += 1;
    const command = String(event.command?.name || 'unknown');
    const subcommand = String(event.command?.subcommand || '');
    const complexEligible = command === 'doc' && COMPLEX_DOC_SUBCOMMANDS.has(subcommand);
    increment(startedByCommand, command);
    if (complexEligible) complex.eligibleStarted += 1;
    else if (command === 'doc') complex.unrecognizedSubcommand += 1;
    return { command, complexEligible };
  };
  const recordFinished = (started, event, key) => {
    totals.finished += 1;
    if (event.parseStatus === 'accepted') parse.accepted += 1;
    else if (event.parseStatus === 'rejected') parse.rejected += 1;
    else parse.unknown += 1;
    const outcome = String(event.outcome?.category || '');
    const diagnosticCode = String(event.diagnostic?.code || '');
    const diagnosticFingerprint = String(event.diagnostic?.fingerprint || USAGE_ERROR_UNKNOWN_FINGERPRINT);
    const subcommand = String(event.command?.subcommand || '');
    const subcommandKey = `${started.command}\n${subcommand}`;
    increment(finishedByCommand, started.command);
    increment(finishedBySubcommand, subcommandKey);
    if (ERROR_OUTCOMES.has(outcome)) outcomes.errors += 1;
    if (ERROR_OUTCOMES.has(outcome)) {
      increment(errorByCommand, started.command);
      increment(errorBySubcommand, subcommandKey);
      increment(errorByDiagnosticCode, diagnosticCode || 'unknown');
    }
    if (started.command === 'doc' && diagnosticCode === 'DOC_COMMAND_FAILED') {
      docCommandFailed.total += 1;
      increment(docCommandFailed.bySubcommand, subcommand || 'unknown');
      increment(docCommandFailed.byFingerprint, diagnosticFingerprint || USAGE_ERROR_UNKNOWN_FINGERPRINT);
    }
    if (outcome === 'findings') outcomes.findings += 1;
    if (outcome === 'governance_blocked') outcomes.governanceBlocked += 1;
    if (outcome === 'usage_error') {
      usageError.total += 1;
      increment(usageError.bySource, String(event.source || 'user'));
      increment(usageError.byFingerprint, diagnosticFingerprint);
    }
    const sampleIdentity = `${key}:${event.eventId}`;
    const durationMs = Number(event.performance?.durationMs) || 0;
    const source = String(event.source || 'user');
    const packaged = event.runtime?.packaged === true;
    durations.add(durationMs, sampleIdentity);
    quantilesFor(durationByCommand, started.command).add(durationMs, sampleIdentity);
    quantilesFor(durationBySource, source).add(durationMs, sampleIdentity);
    quantilesFor(durationByPackaged, packaged).add(durationMs, sampleIdentity);
    quantilesFor(durationBySubcommand, subcommandKey).add(durationMs, sampleIdentity);
    if (started.command === 'audit') {
      quantilesFor(auditDurationBySource, source).add(durationMs, sampleIdentity);
      quantilesFor(auditDurationByPackaged, packaged).add(durationMs, sampleIdentity);
      quantilesFor(auditDurationBySubcommand, subcommand).add(durationMs, sampleIdentity);
    }
    if (started.command === 'gate') quantilesFor(gateDurationBySubcommand, subcommand).add(durationMs, sampleIdentity);
    if (started.command === 'hierarchy') {
      recordDurationEvent(hierarchySlowEvents, {
        timestamp: event.timestamp,
        eventId: event.eventId,
        projectId: String(event.project?.id || ''),
        command: started.command,
        subcommand,
        source,
        packaged,
        durationMs,
      });
    }
    recordDurationEvent(performanceSlowestEvents, {
      timestamp: event.timestamp,
      eventId: event.eventId,
      projectId: String(event.project?.id || ''),
      command: started.command,
      subcommand,
      source,
      packaged,
      durationMs,
      outputKind: String(event.output?.outputKind || 'none'),
      diagnosticCode: String(event.diagnostic?.code || ''),
      diagnosticFingerprint: String(event.diagnostic?.fingerprint || ''),
    });
    if (event.output?.largeOutput === true) {
      largeOutput.count += 1;
      largeOutput.totalChars += Number(event.output.totalChars) || 0;
      largeOutput.estimatedTokens += Number(event.output.estimatedTokens) || 0;
      const byCommand = largeOutputEntryFor(largeOutput.byCommand, started.command);
      byCommand.count += 1;
      byCommand.totalChars += Number(event.output.totalChars) || 0;
      byCommand.estimatedTokens += Number(event.output.estimatedTokens) || 0;
      const bySubcommand = largeOutputEntryFor(
        largeOutput.bySubcommand,
        `${started.command}\n${String(event.command?.subcommand || '')}`,
      );
      bySubcommand.count += 1;
      bySubcommand.totalChars += Number(event.output.totalChars) || 0;
      bySubcommand.estimatedTokens += Number(event.output.estimatedTokens) || 0;
      recordLargeOutputEvent(largeOutput.topEvents, {
        timestamp: event.timestamp,
        eventId: event.eventId,
        projectId: String(event.project?.id || ''),
        command: started.command,
        subcommand: String(event.command?.subcommand || ''),
        totalChars: Number(event.output.totalChars) || 0,
        estimatedTokens: Number(event.output.estimatedTokens) || 0,
        outputKind: String(event.output.outputKind || 'none'),
      });
    }
    if (typeof options.onDurationSamplePeak === 'function') options.onDurationSamplePeak(durations.heap.length);
    if (!started.complexEligible) return;
    complex.eligibleFinished += 1;
    if (event.parseStatus === 'rejected') complex.rejected += 1;
    else if (event.parseStatus === 'unknown') complex.unknown += 1;
    else if (outcome === 'success') complex.acceptedSuccess += 1;
    else complex.acceptedNonSuccess += 1;
  };
  const recordCapacityUnknownStarted = (event, key, alreadyUnknown = false) => {
    totals.started += 1;
    const command = String(event.command?.name || 'unknown');
    const subcommand = String(event.command?.subcommand || '');
    increment(startedByCommand, command);
    lifecycle.completionUnknown += 1;
    lifecycle.capacityRecovered += 1;
    if (!alreadyUnknown) {
      lifecycle.skippedDueToCapacity += 1;
      lifecycle.unknown += 1;
    }
    if (command === 'doc' && COMPLEX_DOC_SUBCOMMANDS.has(subcommand)) complex.capacityUnknown += 1;
    resolvedCapacity.add(key);
  };

  const scan = await scanEventWindow(options, async (event, sortKey) => {
    if (excludedInvocationId && event.invocationId === excludedInvocationId) {
      excludedCurrentInvocationEvents += 1;
      return;
    }
    const key = `${sortKey.projectId}:${event.invocationId}`;
    if (event.eventType === 'started') {
      if (active.has(key) || completed.has(key)) {
        lifecycle.duplicateStarted += 1;
        return;
      }
      if (resolvedCapacity.has(key)) {
        lifecycle.duplicateStarted += 1;
        return;
      }
      if (evictedActive.has(key)) {
        lifecycle.duplicateStarted += 1;
        lifecycle.capacityRecovered += 1;
        return;
      }
      if (evictedCompleted.has(key)) {
        recordCapacityUnknownStarted(event, key);
        return;
      }
      if (!pendingFinished.has(key) && evictedPendingFinished.has(key)) {
        recordCapacityUnknownStarted(event, key, true);
        return;
      }
      const started = recordStarted(event, key);
      if (!started) return;
      if (pendingFinished.has(key)) {
        const finished = pendingFinished.get(key);
        pendingFinished.delete(key);
        recordFinished(started, finished, key);
        rememberCompleted(key);
      } else {
        rememberActive(key, started);
      }
      return;
    }
    if (event.eventType !== 'finished') return;
    if (completed.has(key) || pendingFinished.has(key)) {
      lifecycle.duplicateFinished += 1;
      return;
    }
    if (active.has(key)) {
      const started = active.get(key);
      active.delete(key);
      recordFinished(started, event, key);
      rememberCompleted(key);
      return;
    }
    if (resolvedCapacity.has(key) || evictedCompleted.has(key) || evictedPendingFinished.has(key)) {
      lifecycle.duplicateFinished += 1;
      lifecycle.capacityRecovered += 1;
      return;
    }
    if (evictedActive.has(key)) {
      lifecycle.capacityRecovered += 1;
      resolvedCapacity.add(key);
      return;
    }
    rememberPendingFinished(key, event);
  });

  lifecycle.orphanFinished = pendingFinished.size;
  const eligibleStarted = Math.max(0, totals.started - lifecycle.completionUnknown);
  totals.incomplete = Math.max(0, eligibleStarted - totals.finished);
  const lifecycleApproximate = lifecycle.activeEvicted > 0 || lifecycle.completedEvicted > 0 || lifecycle.pendingFinishedEvicted > 0;
  const complexIncomplete = Math.max(0, complex.eligibleStarted - complex.eligibleFinished);
  return {
    ...scan,
    stats: {
      totals,
      lifecycle: {
        ...lifecycle,
        stateLimitPerSet: MAX_LIFECYCLE_ENTRIES,
        approximate: lifecycleApproximate,
        key: 'projectId+invocationId',
        capacityRecovery: {
          fixedMemory: true,
          filterCount: 4,
          bitSizePerFilter: LIFECYCLE_BLOOM_BITS,
          byteSizeTotal: (LIFECYCLE_BLOOM_BITS / 8) * 4,
          hashCount: LIFECYCLE_BLOOM_HASHES,
          inserted: {
            active: evictedActive.inserted,
            completed: evictedCompleted.inserted,
            pendingFinished: evictedPendingFinished.inserted,
            resolved: resolvedCapacity.inserted,
          },
          estimatedFalsePositiveRate: {
            active: evictedActive.estimatedFalsePositiveRate(),
            completed: evictedCompleted.estimatedFalsePositiveRate(),
            pendingFinished: evictedPendingFinished.estimatedFalsePositiveRate(),
            resolved: resolvedCapacity.estimatedFalsePositiveRate(),
          },
          limitations: '固定内存 Bloom filter 可能出现 false positive，从而把真实 incomplete/orphan 保守归入 capacity unknown；误判概率随 inserted 增长并在 estimatedFalsePositiveRate 中公开',
        },
      },
      exclusions: { currentInvocationEvents: excludedCurrentInvocationEvents },
      usageShare: { denominator: totals.started, commands: sortedEntries(startedByCommand, ([command, numerator]) => ({ command, ...ratio(numerator, totals.started) })) },
      parseCorrectness: { ...ratio(parse.accepted, parse.accepted + parse.rejected), ...parse, incomplete: totals.incomplete, definition: 'accepted / (accepted + rejected)；只统计已配对 finished，不代表业务执行成功率' },
      completionRate: ratio(totals.finished, eligibleStarted),
      errorRate: ratio(outcomes.errors, totals.finished),
      findings: ratio(outcomes.findings, totals.finished),
      governanceBlocked: ratio(outcomes.governanceBlocked, totals.finished),
      errors: {
        byCommand: sortedEntries(errorByCommand, ([command, numerator]) => ({
          command,
          ...ratio(numerator, count(finishedByCommand, command)),
        })),
        bySubcommand: sortedEntries(errorBySubcommand, ([key, numerator]) => {
          const [command, subcommand = ''] = key.split('\n');
          return {
            command,
            subcommand,
            ...ratio(numerator, count(finishedBySubcommand, key)),
          };
        }),
        byDiagnosticCode: sortedEntries(errorByDiagnosticCode, ([code, numerator]) => ({
          code,
          ...ratio(numerator, outcomes.errors),
        })),
        docCommandFailures: {
          total: docCommandFailed.total,
          bySubcommand: sortedEntries(docCommandFailed.bySubcommand, ([subcommand, numerator]) => ({
            subcommand,
            ...ratio(numerator, docCommandFailed.total),
          })),
          byFingerprint: sortedEntries(docCommandFailed.byFingerprint, ([fingerprint, numerator]) => ({
            fingerprint,
            ...ratio(numerator, docCommandFailed.total),
          })),
          definition: 'DOC_COMMAND_FAILED 按 doc 子命令和 diagnostic fingerprint 聚合，用于定位 doc show/create/update/refresh-proofs/split-section 的重复失败链路；不输出原始参数值或错误正文。',
        },
      },
      performance: {
        durationMs: durations.summary(),
        byCommand: sortedEntries(durationByCommand, ([command, quantiles]) => ({ command, ...quantiles.summary() })),
        bySource: sortedEntries(durationBySource, ([source, quantiles]) => ({ source, ...quantiles.summary() })),
        byPackaged: sortedEntries(durationByPackaged, ([packaged, quantiles]) => ({ packaged: summarizeBooleanKey(packaged), ...quantiles.summary() })),
        bySubcommand: sortedEntries(durationBySubcommand, ([key, quantiles]) => {
          const [command, subcommand = ''] = key.split('\n');
          return { command, subcommand, ...quantiles.summary() };
        }),
        byAudit: {
          bySource: sortedEntries(auditDurationBySource, ([source, quantiles]) => ({ source, ...quantiles.summary() })),
          byPackaged: sortedEntries(auditDurationByPackaged, ([packaged, quantiles]) => ({ packaged: summarizeBooleanKey(packaged), ...quantiles.summary() })),
          bySubcommand: sortedEntries(auditDurationBySubcommand, ([subcommand, quantiles]) => ({ subcommand, ...quantiles.summary() })),
        },
        byGate: {
          bySubcommand: sortedEntries(gateDurationBySubcommand, ([subcommand, quantiles]) => ({ subcommand, ...quantiles.summary() })),
        },
        topEvents: performanceSlowestEvents.map((item) => ({ ...item })),
        hierarchySlowEvents: hierarchySlowEvents.map((item) => ({ ...item })),
      },
      largeOutput: {
        thresholdChars: largeOutput.thresholdChars,
        count: largeOutput.count,
        totalChars: largeOutput.totalChars,
        estimatedTokens: largeOutput.estimatedTokens,
        byCommand: sortedEntries(largeOutput.byCommand, ([command, row]) => ({ command, ...row })),
        bySubcommand: sortedEntries(largeOutput.bySubcommand, ([key, row]) => {
          const [command, subcommand = ''] = key.split('\n');
          return { command, subcommand, ...row };
        }),
        topEvents: largeOutput.topEvents.map((item) => ({ ...item })),
      },
      complexDocumentEditing: {
        proxy: true,
        eligibleSubcommands: [...COMPLEX_DOC_SUBCOMMANDS],
        oneShotInvocationSuccessRate: ratio(complex.acceptedSuccess, complex.eligibleStarted),
        acceptedSuccess: complex.acceptedSuccess,
        acceptedNonSuccess: complex.acceptedNonSuccess,
        rejected: complex.rejected,
        unknown: complex.unknown,
        incomplete: complexIncomplete,
        exclusions: { unrecognizedSubcommand: complex.unrecognizedSubcommand, capacityUnknown: complex.capacityUnknown },
        definition: '可验证代理指标：已配对、accepted 且 outcome=success 的 eligible invocation / eligible unique started invocation；不评价 AI 工作质量或意图级正确性',
        limitations: '无法识别为 doc/subcommand 的事件不进入 eligible 分母；lifecycle.approximate=true 时配对状态发生容量驱逐',
      },
      usageError: {
        total: usageError.total,
        bySource: sortedEntries(usageError.bySource, ([source, numerator]) => ({ source, ...ratio(numerator, usageError.total) })),
        byFingerprint: sortedEntries(usageError.byFingerprint, ([fingerprint, numerator]) => ({
          fingerprint,
          ...ratio(numerator, usageError.total),
        })),
        definition: 'usage_error 分类按 source 与 diagnostic.fingerprint 统计；未携带 fingerprint 的事件归入 unknown。',
      },
    },
  };
}

module.exports = { MAX_LIFECYCLE_ENTRIES, MAX_QUANTILE_SAMPLES, buildEventStats };
