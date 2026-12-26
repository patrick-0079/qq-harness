import { activeStatuses, terminalStatuses, waitingStatuses, matchesOrigin } from "./task-state.js";
import { taskTags } from "./task-tags.js";

// All interpolated fragments are constants. User-supplied filters are bound parameters.
const names = (values) => values.map((v) => `'${v}'`).join(",");
const active = `status IN (${names(activeStatuses)})`;
const visible = "NOT coalesce(json_extract(data, '$.archived'), 0)";
const client = "json_extract(data, '$.origin.clientId')";
const instance = "json_extract(data, '$.origin.instanceId')";
const scopeKey = "json_extract(data, '$.origin.scope')";
const started = "json_extract(data, '$.startedAt')";
const finished = "json_extract(data, '$.finishedAt')";
const archive = "json_extract(data, '$.archiveStatus')";
const points = "json_extract(data, '$.output.pointsCost')";
const account = "json_extract(data, '$.credentialFingerprint')";
// A multi-path extract keeps the original JSON types and leaves prompts and image data out of the index.
const billingFields = `json_extract(data, '$.startedAt', '$.finishedAt', '$.legacySimulation',
  '$.remoteId', '$.input.provider', '$.input.statusPath', '$.output.pointsCost',
  '$.output.costUSD', '$.output.accountBalance')`;
const submitted = "json_extract(data, '$.integration.submittedAt')";
const limits = "json_extract(data, '$.integration.limits')";
const charged = "json_extract(data, '$.integration.charged') = 1";
// Waiting reservations and active attempts without a submission time never expire.
// A charged, archived task still belongs to its budget window.
const chargedAt = `CASE WHEN status IN (${names(waitingStatuses)})
  OR (${active} AND NOT coalesce(${submitted}, 0))
  THEN 9007199254740991 ELSE coalesce(${submitted}, created_at) END`;
const newest = "ORDER BY created_at DESC, rowid DESC";

function matchesText(task, search) {
  // Keep the original Unicode case folding and serialized request body semantics.
  return [
    task.title,
    task.id,
    task.remoteId,
    ...taskTags(task),
    JSON.stringify(task.input?.body ?? {}),
  ].some((value) => value?.toLowerCase().includes(search));
}

/** SQLite owns the projections. Rescheduling, archiving and rollbacks update them atomically. */
export class TaskQueries {
  constructor(db) {
    this.db = db;
    this.statements = new Map();
    db.exec(`
      CREATE INDEX IF NOT EXISTS tasks_visible_time_v1 ON tasks(created_at) WHERE ${visible};
      CREATE INDEX IF NOT EXISTS tasks_visible_status_v1 ON tasks(status, created_at) WHERE ${visible};
      CREATE INDEX IF NOT EXISTS tasks_client_time_v1 ON tasks(${client}, ${instance}, created_at)
        WHERE ${visible} AND ${client} IS NOT NULL;
      CREATE INDEX IF NOT EXISTS tasks_scope_time_v1 ON tasks(${client}, ${instance}, ${scopeKey}, created_at)
        WHERE ${visible} AND ${client} IS NOT NULL;
      CREATE INDEX IF NOT EXISTS tasks_metrics_v1 ON tasks(status, ${started}, ${finished}, ${archive}, ${points})
        WHERE ${visible};
      CREATE INDEX IF NOT EXISTS tasks_charges_v1 ON tasks(${chargedAt}, status, ${submitted}, ${limits})
        WHERE ${charged};
      CREATE INDEX IF NOT EXISTS tasks_account_v1 ON tasks(${account}, created_at, ${billingFields})
        WHERE ${account} IS NOT NULL;`);
  }

  statement(sql) {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  recent(clientId, instanceId, scope) {
    if (
      typeof clientId !== "string" ||
      typeof instanceId !== "string" ||
      (scope != null && typeof scope !== "string")
    )
      return [];
    const scoped = scope != null;
    const rows = this.statement(
      `SELECT data FROM tasks
      WHERE ${visible} AND ${client} = ? AND ${instance} = ? ${scoped ? "AND " + scopeKey + " = ?" : ""}
      ${newest} LIMIT 50`,
    ).all(clientId, instanceId, ...(scoped ? [scope] : []));
    return rows.map(({ data }) => JSON.parse(data));
  }

  queue(clientId, instanceId, scope) {
    const rows = this.statement(
      `SELECT id, status, ${client} AS clientId, ${instance} AS instanceId,
      ${scopeKey} AS scope, json_extract(data, '$.lastError') AS lastError
      FROM tasks WHERE status IN ('queued', ${names(activeStatuses)}) AND ${visible}
      ORDER BY created_at, rowid`,
    ).all();
    const positions = new Map();
    let active = 0,
      scopeActive = 0,
      scopeQueued = 0,
      blockedQueued = 0;
    for (const row of rows) {
      const own = row.clientId != null && matchesOrigin(row, clientId, instanceId, scope);
      if (row.status === "queued") {
        positions.set(row.id, positions.size + 1);
        if (row.lastError?.startsWith("提交需要恢复")) blockedQueued++;
        if (own) scopeQueued++;
      } else {
        active++;
        if (own) scopeActive++;
      }
    }
    return { positions, active, scopeActive, scopeQueued, blockedQueued };
  }

  position(id) {
    return this.statement(
      `SELECT count(*) AS n FROM tasks
      WHERE status = 'queued' AND ${visible} AND (created_at, rowid) <=
        (SELECT created_at, rowid FROM tasks WHERE id = ? AND status = 'queued' AND ${visible})`,
    ).get(id).n;
  }

  chargesSince(cutoff) {
    const rows = this.statement(
      `SELECT status, ${chargedAt} AS chargedAt,
      ${submitted} AS submittedAt, ${limits} AS limits
      FROM tasks INDEXED BY tasks_charges_v1 WHERE ${charged} AND ${chargedAt} > ?`,
    ).all(cutoff);
    return rows.map(({ status, chargedAt, submittedAt, limits }) => ({
      status,
      chargedAt,
      submittedAt,
      limits: limits ? JSON.parse(limits) : [],
    }));
  }

  *billing(liblib, openai) {
    const rows = this.statement(
      `SELECT created_at AS createdAt, ${account} AS credentialFingerprint,
      ${billingFields} AS fields FROM tasks WHERE ${account} IN (?, ?) ${newest}`,
    ).iterate(liblib, openai);
    for (const { createdAt, credentialFingerprint, fields } of rows) {
      const [
        startedAt,
        finishedAt,
        legacySimulation,
        remoteId,
        provider,
        statusPath,
        pointsCost,
        costUSD,
        accountBalance,
      ] = JSON.parse(fields);
      yield {
        createdAt,
        credentialFingerprint,
        startedAt,
        finishedAt,
        legacySimulation,
        remoteId,
        input: { provider, statusPath },
        output: { pointsCost, costUSD, accountBalance },
      };
    }
  }

  legacyTasks() {
    return this.statement(
      `SELECT data FROM tasks WHERE json_type(data, '$.mode') IS NOT NULL ${newest}`,
    )
      .all()
      .map((row) => JSON.parse(row.data));
  }

  interruptedTasks() {
    return this.statement(
      `SELECT data FROM tasks WHERE ${visible} AND (
      (status = 'succeeded' AND json_extract(data, '$.output') IS NOT NULL
       AND coalesce(${archive}, '') IN ('', 0, 'saving'))
      OR json_extract(data, '$.callback.status') = 'sending') ${newest}`,
    )
      .all()
      .map((row) => JSON.parse(row.data));
  }

  hasOtherRemoteId(id, remoteId) {
    return !!this.statement(
      `SELECT 1 FROM tasks WHERE ${visible} AND id <> ?
      AND json_extract(data, '$.remoteId') = ? LIMIT 1`,
    ).get(id, remoteId);
  }

  stats(now) {
    const rows = this.statement(
      `SELECT status, count(*) AS n,
      total(CASE WHEN status = 'succeeded' AND ${started} IS NOT NULL
        THEN max(0, coalesce(${finished}, ?) - ${started}) ELSE 0 END) AS runMs,
      total(${points}) AS pointsCost,
      count(*) FILTER (WHERE ${archive} IN ('partial', 'failed')) AS failures
      FROM tasks INDEXED BY tasks_metrics_v1 WHERE ${visible} GROUP BY status`,
    ).all(now);
    const counts = Object.fromEntries(
      ["queued", ...activeStatuses, ...terminalStatuses].map((s) => [s, 0]),
    );
    let total = 0,
      averageRunMs = 0,
      pointsCost = 0,
      archiveFailures = 0;
    for (const row of rows) {
      counts[row.status] = row.n;
      total += row.n;
      if (row.status === "succeeded") averageRunMs = Math.round(row.runMs / row.n);
      pointsCost += row.pointsCost;
      archiveFailures += row.failures;
    }
    return {
      counts,
      total,
      active: activeStatuses.reduce((n, s) => n + counts[s], 0),
      averageRunMs,
      pointsCost,
      archiveFailures,
    };
  }

  page({ status, q, tag, offset, limit }, stats) {
    const search = String(q).toLowerCase().slice(0, 200);
    const args = [];
    let predicate = visible;
    if (status === "active") predicate += " AND " + active;
    else if (status) {
      predicate += " AND status = ?";
      args.push(status);
    }
    if (tag) {
      predicate += " AND EXISTS (SELECT 1 FROM json_each(data, '$.tags') WHERE value = ?)";
      args.push(tag);
    }
    const sql = `SELECT data FROM tasks WHERE ${predicate} ${newest}`;
    if (search) {
      const tasks = [];
      let total = 0;
      for (const row of this.statement(sql).iterate(...args)) {
        const task = JSON.parse(row.data);
        if (!matchesText(task, search)) continue;
        if (total >= offset && tasks.length < limit) tasks.push(task);
        total++;
      }
      return { total, tasks };
    }
    const total = tag
      ? this.statement(`SELECT count(*) AS n FROM tasks WHERE ${predicate}`).get(...args).n
      : !status
        ? stats.total
        : status === "active"
          ? stats.active
          : Object.hasOwn(stats.counts, status)
            ? stats.counts[status]
            : 0;
    const rows =
      offset >= total ? [] : this.statement(sql + " LIMIT ? OFFSET ?").all(...args, limit, offset);
    return { total, tasks: rows.map(({ data }) => JSON.parse(data)) };
  }
}
