import mysql, { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from "mysql2/promise";
import { MysqlConfig } from "./config";
import { Settings } from "./config";
import { LOOKBACK_CURSOR, SyncTotals, StoredCursor } from "./db";
import { broadcastLead, formatDate, LeadRecord, parseDate } from "./normalize";
import { EmailAccount, WelcomeLead, WelcomeWrite } from "./welcome-email";
import { WhatsAppLead, WhatsAppWrite } from "./whatsapp";
import { WELCOME_SCHEMA, WHATSAPP_SCHEMA } from "./welcome-template";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sync_cursors (
  form_id VARCHAR(64) NOT NULL,
  form_name TEXT,
  watermark DATETIME NULL,
  last_fetched INT NOT NULL,
  last_saved INT NOT NULL,
  last_error TEXT,
  updated_at DATETIME NULL,
  PRIMARY KEY (form_id)
);
CREATE TABLE IF NOT EXISTS sync_runs (
  id INT NOT NULL AUTO_INCREMENT,
  started_at DATETIME NOT NULL,
  finished_at DATETIME NULL,
  status VARCHAR(32) NOT NULL,
  forms_checked INT NOT NULL,
  leads_fetched INT NOT NULL,
  leads_saved INT NOT NULL,
  error TEXT,
  PRIMARY KEY (id)
);
`;

type SqlRow = RowDataPacket & Record<string, unknown>;

export class MysqlLeadDatabase {
  private connection: PoolConnection | null = null;

  constructor(private readonly pool: Pool) {}

  static async open(config: MysqlConfig): Promise<MysqlLeadDatabase> {
    const pool = mysql.createPool({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      database: config.database,
      connectionLimit: 4,
      connectTimeout: 15000,
      dateStrings: true,
    });
    const database = new MysqlLeadDatabase(pool);
    for (const statement of SCHEMA.split(";").map((part) => part.trim()).filter(Boolean)) {
      await pool.query(statement);
    }
    await pool.query(WELCOME_SCHEMA);
    await pool.query(WHATSAPP_SCHEMA);
    await database.requireUniqueLeadId();
    return database;
  }

  // The upsert only updates an existing lead when meta_lead_id has its own UNIQUE index.
  // Without it every run would insert the overlap window again as duplicate rows.
  private async requireUniqueLeadId(): Promise<void> {
    const [rows] = await this.query<SqlRow[]>("SHOW INDEX FROM leads WHERE Non_unique = 0");
    const columns = new Map<string, string[]>();
    for (const row of rows) {
      const key = String(row.Key_name);
      columns.set(key, [...(columns.get(key) ?? []), String(row.Column_name)]);
    }
    const unique = [...columns.values()].some((names) => names.length === 1 && names[0] === "meta_lead_id");
    if (unique) return;
    await this.pool.end();
    throw new Error(
      "The hosted leads table has no UNIQUE index on meta_lead_id, so syncing would duplicate leads. " +
        "Run: ALTER TABLE leads ADD UNIQUE KEY uq_meta_lead_id (meta_lead_id)",
    );
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async transaction(work: () => Promise<void> | void): Promise<void> {
    const connection = await this.pool.getConnection();
    this.connection = connection;
    try {
      await connection.beginTransaction();
      await work();
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      this.connection = null;
      connection.release();
    }
  }

  async upsertLead(row: LeadRecord): Promise<"inserted" | "updated"> {
    const stored = broadcastLead(row);
    const sql = `
      INSERT INTO leads (
        meta_lead_id, page_id, page_name, lead_date, ad_id, ad_name, adset_id, adset_name, campaign_id,
        full_name, phone_number, email, inbox_url, campaign_name, form_id, form_name, is_organic,
        platform, lead_status, interest, contact_time, answers
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE
        page_id = COALESCE(VALUES(page_id), leads.page_id),
        page_name = COALESCE(VALUES(page_name), leads.page_name),
        lead_date = VALUES(lead_date),
        ad_id = COALESCE(VALUES(ad_id), leads.ad_id),
        ad_name = COALESCE(VALUES(ad_name), leads.ad_name),
        adset_id = COALESCE(VALUES(adset_id), leads.adset_id),
        adset_name = COALESCE(VALUES(adset_name), leads.adset_name),
        campaign_id = COALESCE(VALUES(campaign_id), leads.campaign_id),
        full_name = COALESCE(VALUES(full_name), leads.full_name),
        phone_number = COALESCE(VALUES(phone_number), leads.phone_number),
        email = COALESCE(VALUES(email), leads.email),
        inbox_url = COALESCE(VALUES(inbox_url), leads.inbox_url),
        campaign_name = COALESCE(VALUES(campaign_name), leads.campaign_name),
        form_id = COALESCE(VALUES(form_id), leads.form_id),
        form_name = COALESCE(VALUES(form_name), leads.form_name),
        is_organic = COALESCE(VALUES(is_organic), leads.is_organic),
        platform = COALESCE(VALUES(platform), leads.platform),
        lead_status = COALESCE(VALUES(lead_status), leads.lead_status),
        interest = COALESCE(VALUES(interest), leads.interest),
        contact_time = COALESCE(VALUES(contact_time), leads.contact_time),
        answers = IF(VALUES(answers) = '{}', leads.answers, VALUES(answers))`;
    const [result] = await this.query<ResultSetHeader>(sql, [
      stored.meta_lead_id,
      stored.page_id,
      stored.page_name,
      stored.lead_date,
      stored.ad_id,
      stored.ad_name,
      stored.adset_id,
      stored.adset_name,
      stored.campaign_id,
      stored.full_name,
      stored.phone_number,
      stored.email,
      stored.inbox_url,
      stored.campaign_name,
      stored.form_id,
      stored.form_name,
      stored.is_organic,
      stored.platform,
      stored.lead_status,
      stored.interest,
      stored.contact_time,
      stored.answers,
    ]);
    return result.affectedRows === 1 ? "inserted" : "updated";
  }

  async countLeads(): Promise<number> {
    const [rows] = await this.query<SqlRow[]>("SELECT COUNT(*) AS count FROM leads");
    return Number(rows[0]?.count ?? 0);
  }

  async getCursor(formId: string): Promise<StoredCursor | null> {
    const [rows] = await this.query<SqlRow[]>("SELECT * FROM sync_cursors WHERE form_id = ? LIMIT 1", [formId]);
    const row = rows[0];
    if (!row) return null;
    return {
      formId: String(row.form_id),
      formName: row.form_name ? String(row.form_name) : null,
      watermark: row.watermark ? parseDate(String(row.watermark)) : null,
    };
  }

  /**
   * True after a lookback finishes cleanly. A single-day sync does not save a cursor,
   * so it cannot satisfy this, and a failed lookback stays false so the next run retries it.
   */
  async hasSuccessfulRun(): Promise<boolean> {
    const [rows] = await this.query<SqlRow[]>(
      `SELECT 1 AS ok
       FROM sync_runs
       WHERE status = 'ok'
         AND EXISTS (SELECT 1 FROM sync_cursors WHERE watermark IS NOT NULL)
       LIMIT 1`,
    );
    return rows.length > 0;
  }

  /** Start time of the most recent run that saved at least one form. */
  async latestWatermark(): Promise<Date | null> {
    const [rows] = await this.query<SqlRow[]>(
      "SELECT MAX(watermark) AS watermark FROM sync_cursors WHERE form_id != ?",
      [LOOKBACK_CURSOR],
    );
    const value = rows[0]?.watermark;
    return value ? parseDate(String(value)) : null;
  }

  /** True after SYNC_ON_START has finished one full lookback. A one-day sync does not set this. */
  async hasLookback(): Promise<boolean> {
    return (await this.getCursor(LOOKBACK_CURSOR))?.watermark != null;
  }

  async markLookback(when: Date = new Date()): Promise<void> {
    await this.saveCursor({
      formId: LOOKBACK_CURSOR,
      formName: "lookback",
      watermark: when,
      lastFetched: 0,
      lastSaved: 0,
      lastError: null,
    });
  }

  /** Records a failed form. A form seen for the first time keeps `resumeFrom` so the next run retries the same window. */
  async markCursorError(formId: string, formName: string, error: string, resumeFrom: Date | null = null): Promise<void> {
    await this.query(
      `INSERT INTO sync_cursors (form_id, form_name, watermark, last_fetched, last_saved, last_error, updated_at)
       VALUES (?, ?, ?, 0, 0, ?, ?)
       ON DUPLICATE KEY UPDATE form_name = VALUES(form_name), last_error = VALUES(last_error), updated_at = VALUES(updated_at)`,
      [formId, formName, resumeFrom ? formatDate(resumeFrom) : null, error.slice(0, 2000), formatDate(new Date())],
    );
  }

  async saveCursor(input: {
    formId: string;
    formName: string;
    watermark: Date;
    lastFetched: number;
    lastSaved: number;
    lastError: string | null;
  }): Promise<void> {
    await this.query(
      `INSERT INTO sync_cursors (form_id, form_name, watermark, last_fetched, last_saved, last_error, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         form_name = VALUES(form_name),
         watermark = VALUES(watermark),
         last_fetched = VALUES(last_fetched),
         last_saved = VALUES(last_saved),
         last_error = VALUES(last_error),
         updated_at = VALUES(updated_at)`,
      [
        input.formId,
        input.formName,
        formatDate(input.watermark),
        input.lastFetched,
        input.lastSaved,
        input.lastError,
        formatDate(new Date()),
      ],
    );
  }

  async startRun(): Promise<number> {
    const now = formatDate(new Date());
    await this.query(
      `UPDATE sync_runs SET status = 'interrupted', finished_at = ?, error = ? WHERE status = 'running'`,
      [now, "The sync process stopped before this run finished."],
    );
    const [result] = await this.query<ResultSetHeader>(
      `INSERT INTO sync_runs (started_at, status, forms_checked, leads_fetched, leads_saved) VALUES (?, 'running', 0, 0, 0)`,
      [now],
    );
    return result.insertId;
  }

  async finishRun(id: number, status: string, totals: SyncTotals, error: string | null): Promise<void> {
    await this.query(
      `UPDATE sync_runs
       SET status = ?, finished_at = ?, forms_checked = ?, leads_fetched = ?, leads_saved = ?, error = ?
       WHERE id = ?`,
      [status, formatDate(new Date()), totals.forms_checked, totals.leads_fetched, totals.leads_saved, error, id],
    );
  }

  async listPendingWelcomeLeads(): Promise<WelcomeLead[]> {
    const cutoff = formatDate(new Date(Date.now() - 30 * 60 * 1000));
    const [rows] = await this.query<SqlRow[]>(
      `SELECT meta_lead_id, email, full_name, page_id, page_name
       FROM leads
       WHERE email IS NOT NULL AND TRIM(email) <> ''
         AND NOT EXISTS (
           SELECT 1 FROM welcome_emails w
           WHERE w.lead_id = leads.meta_lead_id
             AND (
               w.status = 'sent'
               OR (w.status = 'skipped' AND lower(trim(w.email)) = lower(trim(leads.email)))
               OR (w.status = 'sending' AND w.updated_at >= ?)
             )
         )
       ORDER BY lead_date, meta_lead_id`,
      [cutoff],
    );
    return rows.map((row) => ({
      id: String(row.meta_lead_id),
      email: String(row.email ?? "").trim(),
      fullName: row.full_name ? String(row.full_name) : null,
      pageId: row.page_id ? String(row.page_id) : null,
      pageName: row.page_name ? String(row.page_name) : null,
    }));
  }

  async claimWelcomeLead(lead: WelcomeLead, clinic: string): Promise<boolean> {
    const now = formatDate(new Date());
    const cutoff = formatDate(new Date(Date.now() - 30 * 60 * 1000));
    const [updated] = await this.query<ResultSetHeader>(
      `UPDATE welcome_emails
       SET email = ?, clinic = ?, status = 'sending', updated_at = ?
       WHERE lead_id = ?
         AND (status IN ('failed', 'skipped') OR (status = 'sending' AND updated_at < ?))`,
      [lead.email, clinic, now, lead.id, cutoff],
    );
    if (updated.affectedRows > 0) return true;
    try {
      await this.query(
        `INSERT INTO welcome_emails (lead_id, email, clinic, status, attempts, error, sent_at, updated_at)
         VALUES (?, ?, ?, 'sending', 0, NULL, NULL, ?)`,
        [lead.id, lead.email, clinic, now],
      );
      return true;
    } catch (error) {
      if (isDuplicate(error)) return false;
      throw error;
    }
  }

  async saveWelcomeResult(input: WelcomeWrite): Promise<void> {
    const now = formatDate(new Date());
    const sentAt = input.status === "sent" ? now : null;
    const attempts = input.status === "failed" ? 1 : 0;
    await this.query(
      `INSERT INTO welcome_emails (lead_id, email, clinic, status, attempts, error, sent_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         email = VALUES(email),
         clinic = VALUES(clinic),
         status = IF(VALUES(status) = 'failed' AND attempts + 1 >= 5, 'skipped', VALUES(status)),
         attempts = IF(VALUES(status) = 'failed', attempts + 1, attempts),
         error = VALUES(error),
         sent_at = COALESCE(VALUES(sent_at), sent_at),
         updated_at = VALUES(updated_at)`,
      [input.leadId, input.email, input.clinic, input.status, attempts, input.error, sentAt, now],
    );
  }

  async listPendingWelcomeWhatsApp(): Promise<WhatsAppLead[]> {
    const cutoff = formatDate(new Date(Date.now() - 30 * 60 * 1000));
    const [rows] = await this.query<SqlRow[]>(
      `SELECT meta_lead_id, phone_number, full_name, page_id, page_name
       FROM leads
       WHERE phone_number IS NOT NULL AND TRIM(phone_number) <> ''
         AND NOT EXISTS (
           SELECT 1 FROM welcome_whatsapp w
           WHERE w.lead_id = leads.meta_lead_id
             AND (
               w.status = 'sent'
               OR (w.status = 'skipped' AND lower(trim(w.phone)) = lower(trim(leads.phone_number)))
               OR (w.status = 'sending' AND w.updated_at >= ?)
             )
         )
       ORDER BY lead_date, meta_lead_id`,
      [cutoff],
    );
    return rows.map((row) => ({
      id: String(row.meta_lead_id),
      phone: String(row.phone_number ?? "").trim(),
      fullName: row.full_name ? String(row.full_name) : null,
      pageId: row.page_id ? String(row.page_id) : null,
      pageName: row.page_name ? String(row.page_name) : null,
    }));
  }

  async claimWelcomeWhatsApp(lead: WhatsAppLead, clinic: string): Promise<boolean> {
    const now = formatDate(new Date());
    const cutoff = formatDate(new Date(Date.now() - 30 * 60 * 1000));
    const [updated] = await this.query<ResultSetHeader>(
      `UPDATE welcome_whatsapp
       SET phone = ?, clinic = ?, status = 'sending', updated_at = ?
       WHERE lead_id = ?
         AND (status IN ('failed', 'skipped') OR (status = 'sending' AND updated_at < ?))`,
      [lead.phone, clinic, now, lead.id, cutoff],
    );
    if (updated.affectedRows > 0) return true;
    try {
      await this.query(
        `INSERT INTO welcome_whatsapp (lead_id, phone, clinic, status, attempts, wamid, delivery_status, error, sent_at, updated_at)
         VALUES (?, ?, ?, 'sending', 0, NULL, NULL, NULL, NULL, ?)`,
        [lead.id, lead.phone, clinic, now],
      );
      return true;
    } catch (error) {
      if (isDuplicate(error)) return false;
      throw error;
    }
  }

  async saveWelcomeWhatsApp(input: WhatsAppWrite): Promise<void> {
    const now = formatDate(new Date());
    const sentAt = input.status === "sent" ? now : null;
    const attempts = input.status === "failed" ? 1 : 0;
    await this.query(
      `INSERT INTO welcome_whatsapp (lead_id, phone, clinic, status, attempts, wamid, delivery_status, error, sent_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         phone = VALUES(phone),
         clinic = VALUES(clinic),
         status = IF(VALUES(status) = 'failed' AND attempts + 1 >= 5, 'skipped', VALUES(status)),
         attempts = IF(VALUES(status) = 'failed', attempts + 1, attempts),
         wamid = COALESCE(VALUES(wamid), wamid),
         error = VALUES(error),
         sent_at = COALESCE(VALUES(sent_at), sent_at),
         updated_at = VALUES(updated_at)`,
      [input.leadId, input.phone, input.clinic, input.status, attempts, input.wamid, input.error, sentAt, now],
    );
  }

  async updateWhatsAppDelivery(wamid: string, status: string, error: string | null): Promise<void> {
    await this.query(
      `UPDATE welcome_whatsapp SET delivery_status = ?, error = COALESCE(?, error), updated_at = ? WHERE wamid = ?`,
      [status, error, formatDate(new Date()), wamid],
    );
  }

  async loadEmailAccount(): Promise<EmailAccount | null> {
    try {
      const [rows] = await this.query<SqlRow[]>(
        `SELECT sender_name, email_address, smtp_host, smtp_port, smtp_user, smtp_pass
         FROM email_accounts
         WHERE smtp_host IS NOT NULL AND smtp_host <> ''
           AND smtp_user IS NOT NULL AND smtp_user <> ''
           AND smtp_pass IS NOT NULL AND smtp_pass <> ''
         ORDER BY id DESC
         LIMIT 1`,
      );
      const row = rows[0];
      if (!row) return null;
      const port = Number(row.smtp_port);
      return {
        senderName: String(row.sender_name ?? row.email_address ?? row.smtp_user),
        emailAddress: String(row.email_address ?? row.smtp_user),
        smtpHost: String(row.smtp_host),
        smtpPort: Number.isFinite(port) && port > 0 ? port : 465,
        smtpUser: String(row.smtp_user),
        smtpPass: String(row.smtp_pass),
      };
    } catch (error) {
      console.warn(`SMTP account was not loaded: ${error instanceof Error ? error.message : error}`);
      return null;
    }
  }

  async status(settings: Settings): Promise<Record<string, unknown>> {
    const [runs] = await this.query<SqlRow[]>("SELECT * FROM sync_runs ORDER BY id DESC LIMIT 5");
    const [cursors] = await this.query<SqlRow[]>("SELECT * FROM sync_cursors WHERE form_id != ? ORDER BY form_name", [
      LOOKBACK_CURSOR,
    ]);
    return {
      ok: true,
      database: "hostinger",
      lead_count: await this.countLeads(),
      credentials_ready: settings.credentialsReady,
      interval_minutes: settings.intervalMinutes,
      last_run: runs[0] ? runJson(runs[0]) : null,
      recent_runs: runs.map(runJson),
      forms: cursors.map(cursorJson),
    };
  }

  private query<T>(sql: string, values?: unknown[]) {
    const runner = this.connection ?? this.pool;
    return runner.query(sql, values) as Promise<[T, unknown]>;
  }
}

function runJson(run: SqlRow) {
  return {
    id: run.id,
    status: run.status,
    started_at: iso(run.started_at),
    finished_at: iso(run.finished_at),
    forms_checked: run.forms_checked,
    leads_fetched: run.leads_fetched,
    leads_saved: run.leads_saved,
    error: run.error,
  };
}

function cursorJson(cursor: SqlRow) {
  return {
    form_id: cursor.form_id,
    form_name: cursor.form_name,
    watermark: iso(cursor.watermark),
    last_fetched: cursor.last_fetched,
    last_saved: cursor.last_saved,
    last_error: cursor.last_error,
  };
}

function isDuplicate(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: string }).code === "ER_DUP_ENTRY";
}

function iso(value: unknown): string | null {
  if (!value) return null;
  return parseDate(String(value)).toISOString();
}
