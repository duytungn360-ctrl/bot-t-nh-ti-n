import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppDatabase } from "../db/database.js";
import type { AppSettings, BeanRateTier, BigoUnconfirmedReminderConfig } from "../types.js";
import { DEFAULT_BEAN_RATE_TIERS } from "./beanRate.js";

const KEY_GEMINI_API_KEY = "gemini_api_key";
const KEY_GEMINI_MODEL = "gemini_model";
const KEY_AUTO_APPROVE = "auto_approve_confidence";
const KEY_MIN_DELAY = "bot_min_delay_ms";
const KEY_MAX_DELAY = "bot_max_delay_ms";
const KEY_REQUIRE_BANK_MATCH = "require_bank_account_match";
const KEY_AUTO_TRUST_CREATOR = "auto_trust_group_creator";
const KEY_ALLOW_CTV_CHECK_DEBT = "allow_ctv_check_debt";
const KEY_ZALO_AUTO_CONNECT = "zalo_auto_connect";
const KEY_BCMS_BRIDGE_TOKEN = "bcms_bridge_token";
const KEY_BCMS_MAX_KC_TASK = "bcms_max_kc_per_task";
const KEY_BCMS_MAX_KC_HOUR = "bcms_max_kc_per_hour";
const KEY_BCMS_GLOBAL_APPROVE = "bcms_global_approve_pending";
const KEY_BCMS_USERNAME = "bcms_login_username";
const KEY_BCMS_PASSWORD_ENC = "bcms_login_password_enc";
const KEY_BCMS_AUTO_RELOGIN = "bcms_auto_relogin";
const KEY_BIGO_PHONE = "bigo_login_phone";
const KEY_BIGO_PASSWORD_ENC = "bigo_login_password_enc";
const KEY_BIGO_AUTO_RELOGIN = "bigo_auto_relogin";
const KEY_BIGO_DEFAULT_BEAN_TIERS = "bigo_default_bean_rate_tiers";
const KEY_BIGO_UNCONFIRMED_REMINDER_CFG = "bigo_unconfirmed_reminder_config";
const KEY_BIGO_REM_INSTANT_FIRST_MIGRATED = "bigo_rem_instant_first_v1";
const KEY_BIGO_REM_2H_DAILY_MIGRATED = "bigo_rem_2h_3perday_v1";
const KEY_VIETQR_DEFAULT_NOTE = "vietqr_default_note";

export const DEFAULT_BIGO_UNCONFIRMED_REMINDER_CONFIG: BigoUnconfirmedReminderConfig = {
  enabled: true,
  autoFollowUpOfficialReview: true,
  autoConfirmUnpaidOrder: true,
  autoFollowUpSince: "2026-12-02 20:36:00",
  firstDelayMinutes: 0,
  repeatIntervalMinutes: 120,
  maxReminders: 3,
  quietStartHour: 9,
  quietEndHour: 22,
  quietEndMinute: 30,
  messageText: "Đơn này về rồi bấm XÁC NHẬN ĐƠN giúp em nhé. Em cảm ơn ạ! 🙏",
  excludedGroupIds: [],
};
const KEY_DEBT_REPORT_GROUP_ID = "debt_report_group_id";

function maskSecret(secret: string | null): string | null {
  if (!secret) return null;
  if (secret.length <= 10) return "****";
  return `${secret.slice(0, 6)}...${secret.slice(-4)}`;
}

function maskPhone(phone: string | null): string | null {
  if (!phone) return null;
  const clean = phone.trim();
  if (clean.length <= 5) return "****";
  return `${clean.slice(0, 3)}****${clean.slice(-3)}`;
}

function maskUsername(username: string | null): string | null {
  if (!username) return null;
  const clean = username.trim();
  if (clean.length <= 3) return "****";
  if (clean.length <= 6) return `${clean.slice(0, 2)}***`;
  return `${clean.slice(0, 3)}***${clean.slice(-3)}`;
}

function parseBool(raw: string | null | undefined, fallback: boolean): boolean {
  if (raw === null || raw === undefined) return fallback;
  return raw === "true" || raw === "1";
}

export class ConfigService {
  private cachedCipherKey: Buffer | null = null;

  constructor(private readonly db: AppDatabase) {}

  private getLocalCipherKey(): Buffer {
    if (this.cachedCipherKey) return this.cachedCipherKey;
    if (this.db.dbPath === ":memory:") {
      this.cachedCipherKey = crypto.randomBytes(32);
      return this.cachedCipherKey;
    }
    const keyFile = path.join(path.dirname(this.db.dbPath), ".local-secret.key");
    try {
      if (fs.existsSync(keyFile)) {
        const hex = fs.readFileSync(keyFile, "utf-8").trim();
        if (/^[0-9a-f]{64}$/i.test(hex)) {
          this.cachedCipherKey = Buffer.from(hex, "hex");
          return this.cachedCipherKey;
        }
      }
    } catch {
      // regenerate cleanly below
    }
    const fresh = crypto.randomBytes(32);
    fs.mkdirSync(path.dirname(keyFile), { recursive: true });
    fs.writeFileSync(keyFile, fresh.toString("hex"), { encoding: "utf-8", mode: 0o600 });
    this.cachedCipherKey = fresh;
    return fresh;
  }

  private encryptSecret(plain: string): string {
    const key = this.getLocalCipherKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const enc = Buffer.concat([cipher.update(plain, "utf-8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString("base64")}:${tag.toString("base64")}:${enc.toString("base64")}`;
  }

  private decryptSecret(encoded: string | null): string | null {
    if (!encoded || !encoded.startsWith("v1:")) return null;
    try {
      const parts = encoded.split(":");
      if (parts.length !== 4) return null;
      const iv = Buffer.from(parts[1], "base64");
      const tag = Buffer.from(parts[2], "base64");
      const data = Buffer.from(parts[3], "base64");
      const decipher = crypto.createDecipheriv("aes-256-gcm", this.getLocalCipherKey(), iv);
      decipher.setAuthTag(tag);
      const dec = Buffer.concat([decipher.update(data), decipher.final()]);
      return dec.toString("utf-8");
    } catch {
      return null;
    }
  }

  public getGeminiApiKey(): string | null {
    const stored = this.db.getSetting(KEY_GEMINI_API_KEY)?.trim();
    if (stored) return stored;
    const fromEnv = process.env.GEMINI_API_KEY?.trim();
    return fromEnv || null;
  }

  public getGeminiModel(): string {
    return (
      this.db.getSetting(KEY_GEMINI_MODEL)?.trim() ||
      process.env.GEMINI_MODEL?.trim() ||
      "gemini-2.5-flash"
    );
  }

  public getAutoApproveConfidence(): number {
    const raw =
      this.db.getSetting(KEY_AUTO_APPROVE) ??
      process.env.AUTO_APPROVE_CONFIDENCE ??
      "0.85";
    const num = Number(raw);
    if (!Number.isFinite(num)) return 0.85;
    return Math.min(1, Math.max(0.5, num));
  }

  public getBotDelayRange(): { minMs: number; maxMs: number } {
    const minRaw = Number(
      this.db.getSetting(KEY_MIN_DELAY) ?? process.env.BOT_MIN_DELAY_MS ?? "1200"
    );
    const maxRaw = Number(
      this.db.getSetting(KEY_MAX_DELAY) ?? process.env.BOT_MAX_DELAY_MS ?? "2800"
    );
    const minMs = Number.isFinite(minRaw) && minRaw >= 0 ? minRaw : 1200;
    const maxMs = Number.isFinite(maxRaw) && maxRaw >= minMs ? maxRaw : Math.max(minMs, 2800);
    return { minMs, maxMs };
  }

  public getRequireBankAccountMatch(): boolean {
    return parseBool(this.db.getSetting(KEY_REQUIRE_BANK_MATCH), true);
  }

  public getAutoTrustGroupCreator(): boolean {
    return parseBool(this.db.getSetting(KEY_AUTO_TRUST_CREATOR), false);
  }

  public getAllowCtvCheckDebt(): boolean {
    return parseBool(this.db.getSetting(KEY_ALLOW_CTV_CHECK_DEBT), true);
  }

  public getZaloAutoConnect(): boolean {
    const fromEnv = process.env.AUTO_CONNECT_ZALO;
    if (fromEnv === "false") return false;
    return parseBool(this.db.getSetting(KEY_ZALO_AUTO_CONNECT), true);
  }

  public setZaloAutoConnect(enabled: boolean): void {
    this.db.setSetting(KEY_ZALO_AUTO_CONNECT, String(Boolean(enabled)));
  }

  public getBcmsBridgeToken(): string {
    let token = this.db.getSetting(KEY_BCMS_BRIDGE_TOKEN)?.trim();
    if (!token || token.length < 32) {
      token = crypto.randomBytes(32).toString("hex");
      this.db.setSetting(KEY_BCMS_BRIDGE_TOKEN, token);
    }
    return token;
  }

  public rotateBcmsBridgeToken(): string {
    const token = crypto.randomBytes(32).toString("hex");
    this.db.setSetting(KEY_BCMS_BRIDGE_TOKEN, token);
    return token;
  }

  public verifyBcmsBridgeToken(candidate: string | undefined | null): boolean {
    if (!candidate) return false;
    const expected = this.getBcmsBridgeToken();
    const a = Buffer.from(candidate.trim(), "utf-8");
    const b = Buffer.from(expected, "utf-8");
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  public getBcmsMaxKcPerTask(): number {
    const num = Number(this.db.getSetting(KEY_BCMS_MAX_KC_TASK) ?? "500000");
    return Number.isFinite(num) && num > 0 ? Math.round(num) : 500_000;
  }

  public getBcmsMaxKcPerHour(): number {
    const num = Number(this.db.getSetting(KEY_BCMS_MAX_KC_HOUR) ?? "3000000");
    return Number.isFinite(num) && num > 0 ? Math.round(num) : 3_000_000;
  }

  public getBcmsGlobalApprovePending(): boolean {
    return parseBool(this.db.getSetting(KEY_BCMS_GLOBAL_APPROVE), false);
  }

  public getBcmsAutoRelogin(): boolean {
    return parseBool(this.db.getSetting(KEY_BCMS_AUTO_RELOGIN), true);
  }

  public setBcmsCredentials(username: string, password: string): void {
    const cleanUser = username.trim();
    const cleanPass = password;
    if (!cleanUser || !cleanPass) {
      throw new Error("Cần nhập đầy đủ tên đăng nhập và mật khẩu BCMS.");
    }
    this.db.setSetting(KEY_BCMS_USERNAME, cleanUser);
    this.db.setSetting(KEY_BCMS_PASSWORD_ENC, this.encryptSecret(cleanPass));
  }

  public clearBcmsCredentials(): void {
    this.db.setSetting(KEY_BCMS_USERNAME, "");
    this.db.setSetting(KEY_BCMS_PASSWORD_ENC, "");
  }

  public getBcmsCredentials(): { username: string; password: string } | null {
    const storedUser = this.db.getSetting(KEY_BCMS_USERNAME)?.trim();
    const storedEnc = this.db.getSetting(KEY_BCMS_PASSWORD_ENC);
    if (storedUser && storedEnc) {
      const password = this.decryptSecret(storedEnc);
      if (password) return { username: storedUser, password };
    }
    const envUser = process.env.BCMS_LOGIN_USERNAME?.trim();
    const envPass = process.env.BCMS_LOGIN_PASSWORD;
    if (envUser && envPass) {
      return { username: envUser, password: envPass };
    }
    return null;
  }

  public getBigoAutoRelogin(): boolean {
    return parseBool(this.db.getSetting(KEY_BIGO_AUTO_RELOGIN), true);
  }

  public setBigoCredentials(phone: string, password: string): void {
    const cleanPhone = phone.trim();
    const cleanPass = password;
    if (!cleanPhone || !cleanPass) {
      throw new Error("Cần nhập đầy đủ SĐT và mật khẩu Bigo.");
    }
    this.db.setSetting(KEY_BIGO_PHONE, cleanPhone);
    this.db.setSetting(KEY_BIGO_PASSWORD_ENC, this.encryptSecret(cleanPass));
  }

  public clearBigoCredentials(): void {
    this.db.setSetting(KEY_BIGO_PHONE, "");
    this.db.setSetting(KEY_BIGO_PASSWORD_ENC, "");
  }

  public getBigoCredentials(): { phone: string; password: string } | null {
    const phone = this.db.getSetting(KEY_BIGO_PHONE)?.trim();
    const enc = this.db.getSetting(KEY_BIGO_PASSWORD_ENC);
    if (!phone || !enc) return null;
    const password = this.decryptSecret(enc);
    if (!password) return null;
    return { phone, password };
  }

  public getDefaultBeanRateTiers(): BeanRateTier[] {
    const raw = this.db.getSetting(KEY_BIGO_DEFAULT_BEAN_TIERS);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as BeanRateTier[];
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      } catch {
        // fallback below
      }
    }
    return DEFAULT_BEAN_RATE_TIERS;
  }

  public setDefaultBeanRateTiers(tiers: BeanRateTier[]): BeanRateTier[] {
    const clean = tiers.filter((t) => Number.isFinite(t.rateVnd) && t.rateVnd > 0);
    if (clean.length === 0) {
      throw new Error("Bảng rate đậu cần ít nhất 1 mức giá hợp lệ.");
    }
    this.db.setSetting(KEY_BIGO_DEFAULT_BEAN_TIERS, JSON.stringify(clean));
    return clean;
  }

  public getBigoUnconfirmedReminderConfig(): BigoUnconfirmedReminderConfig {
    const raw = this.db.getSetting(KEY_BIGO_UNCONFIRMED_REMINDER_CFG);
    if (!raw) return { ...DEFAULT_BIGO_UNCONFIRMED_REMINDER_CONFIG };
    try {
      const p = JSON.parse(raw) as Partial<BigoUnconfirmedReminderConfig>;
      // One-time upgrade migrations for existing VPS installs:
      //  - legacy untouched firstDelayMinutes (120) -> 0 (instant 24/7 first notice)
      //  - legacy untouched repeatIntervalMinutes (360) -> 120 (every 2h, max 3x/day)
      let mutated = false;
      if (this.db.getSetting(KEY_BIGO_REM_INSTANT_FIRST_MIGRATED) !== "1") {
        if (p.firstDelayMinutes === 120) {
          p.firstDelayMinutes = 0;
          mutated = true;
        }
        this.db.setSetting(KEY_BIGO_REM_INSTANT_FIRST_MIGRATED, "1");
      }
      if (this.db.getSetting(KEY_BIGO_REM_2H_DAILY_MIGRATED) !== "1") {
        if (p.repeatIntervalMinutes === 360) {
          p.repeatIntervalMinutes = 120;
          mutated = true;
        }
        this.db.setSetting(KEY_BIGO_REM_2H_DAILY_MIGRATED, "1");
      }
      if (mutated) {
        this.db.setSetting(KEY_BIGO_UNCONFIRMED_REMINDER_CFG, JSON.stringify(p));
      }
      const firstDelay = Number(p.firstDelayMinutes);
      const repeatInterval = Number(p.repeatIntervalMinutes);
      const maxRem = Number(p.maxReminders);
      const qStart = Number(p.quietStartHour);
      const qEndH = Number(p.quietEndHour);
      const qEndM = Number(p.quietEndMinute);
      return {
        enabled: typeof p.enabled === "boolean" ? p.enabled : DEFAULT_BIGO_UNCONFIRMED_REMINDER_CONFIG.enabled,
        autoFollowUpOfficialReview:
          typeof p.autoFollowUpOfficialReview === "boolean"
            ? p.autoFollowUpOfficialReview
            : DEFAULT_BIGO_UNCONFIRMED_REMINDER_CONFIG.autoFollowUpOfficialReview,
        autoConfirmUnpaidOrder:
          typeof p.autoConfirmUnpaidOrder === "boolean"
            ? p.autoConfirmUnpaidOrder
            : DEFAULT_BIGO_UNCONFIRMED_REMINDER_CONFIG.autoConfirmUnpaidOrder,
        autoFollowUpSince:
          typeof p.autoFollowUpSince === "string" &&
          /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?$/.test(p.autoFollowUpSince.trim())
            ? p.autoFollowUpSince.trim().length === 16
              ? `${p.autoFollowUpSince.trim()}:00`
              : p.autoFollowUpSince.trim()
            : DEFAULT_BIGO_UNCONFIRMED_REMINDER_CONFIG.autoFollowUpSince,
        firstDelayMinutes:
          Number.isFinite(firstDelay) && firstDelay >= 0 && firstDelay <= 1440
            ? Math.round(firstDelay)
            : DEFAULT_BIGO_UNCONFIRMED_REMINDER_CONFIG.firstDelayMinutes,
        repeatIntervalMinutes:
          Number.isFinite(repeatInterval) && repeatInterval >= 30 && repeatInterval <= 4320
            ? Math.round(repeatInterval)
            : DEFAULT_BIGO_UNCONFIRMED_REMINDER_CONFIG.repeatIntervalMinutes,
        maxReminders:
          Number.isFinite(maxRem) && maxRem >= 1 && maxRem <= 10
            ? Math.round(maxRem)
            : DEFAULT_BIGO_UNCONFIRMED_REMINDER_CONFIG.maxReminders,
        quietStartHour:
          Number.isFinite(qStart) && qStart >= 0 && qStart <= 23
            ? Math.floor(qStart)
            : DEFAULT_BIGO_UNCONFIRMED_REMINDER_CONFIG.quietStartHour,
        quietEndHour:
          Number.isFinite(qEndH) && qEndH >= 0 && qEndH <= 23
            ? Math.floor(qEndH)
            : DEFAULT_BIGO_UNCONFIRMED_REMINDER_CONFIG.quietEndHour,
        quietEndMinute:
          Number.isFinite(qEndM) && qEndM >= 0 && qEndM <= 59
            ? Math.floor(qEndM)
            : DEFAULT_BIGO_UNCONFIRMED_REMINDER_CONFIG.quietEndMinute,
        messageText:
          typeof p.messageText === "string" && p.messageText.trim()
            ? p.messageText.trim().slice(0, 500)
            : DEFAULT_BIGO_UNCONFIRMED_REMINDER_CONFIG.messageText,
        excludedGroupIds: Array.isArray(p.excludedGroupIds)
          ? Array.from(new Set(p.excludedGroupIds.map((x) => String(x || "").trim()).filter(Boolean)))
          : [],
      };
    } catch {
      return { ...DEFAULT_BIGO_UNCONFIRMED_REMINDER_CONFIG };
    }
  }

  public updateBigoUnconfirmedReminderConfig(
    patch: Partial<BigoUnconfirmedReminderConfig>
  ): BigoUnconfirmedReminderConfig {
    const cur = this.getBigoUnconfirmedReminderConfig();
    const next: BigoUnconfirmedReminderConfig = {
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : cur.enabled,
      autoFollowUpOfficialReview:
        patch.autoFollowUpOfficialReview !== undefined
          ? Boolean(patch.autoFollowUpOfficialReview)
          : cur.autoFollowUpOfficialReview,
      autoConfirmUnpaidOrder:
        patch.autoConfirmUnpaidOrder !== undefined
          ? Boolean(patch.autoConfirmUnpaidOrder)
          : cur.autoConfirmUnpaidOrder,
      autoFollowUpSince:
        typeof patch.autoFollowUpSince === "string" &&
        /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?$/.test(patch.autoFollowUpSince.trim())
          ? patch.autoFollowUpSince.trim().length === 16
            ? `${patch.autoFollowUpSince.trim()}:00`
            : patch.autoFollowUpSince.trim()
          : cur.autoFollowUpSince,
      firstDelayMinutes:
        patch.firstDelayMinutes !== undefined && Number.isFinite(patch.firstDelayMinutes)
          ? Math.min(1440, Math.max(0, Math.round(patch.firstDelayMinutes)))
          : cur.firstDelayMinutes,
      repeatIntervalMinutes:
        patch.repeatIntervalMinutes !== undefined && Number.isFinite(patch.repeatIntervalMinutes)
          ? Math.min(4320, Math.max(30, Math.round(patch.repeatIntervalMinutes)))
          : cur.repeatIntervalMinutes,
      maxReminders:
        patch.maxReminders !== undefined && Number.isFinite(patch.maxReminders)
          ? Math.min(10, Math.max(1, Math.round(patch.maxReminders)))
          : cur.maxReminders,
      quietStartHour:
        patch.quietStartHour !== undefined && Number.isFinite(patch.quietStartHour)
          ? Math.min(23, Math.max(0, Math.floor(patch.quietStartHour)))
          : cur.quietStartHour,
      quietEndHour:
        patch.quietEndHour !== undefined && Number.isFinite(patch.quietEndHour)
          ? Math.min(23, Math.max(0, Math.floor(patch.quietEndHour)))
          : cur.quietEndHour,
      quietEndMinute:
        patch.quietEndMinute !== undefined && Number.isFinite(patch.quietEndMinute)
          ? Math.min(59, Math.max(0, Math.floor(patch.quietEndMinute)))
          : cur.quietEndMinute,
      messageText:
        patch.messageText !== undefined && patch.messageText.trim()
          ? patch.messageText.trim().slice(0, 500)
          : cur.messageText,
      excludedGroupIds:
        patch.excludedGroupIds !== undefined
          ? Array.from(new Set(patch.excludedGroupIds.map((x) => String(x || "").trim()).filter(Boolean)))
          : cur.excludedGroupIds,
    };
    this.db.setSetting(KEY_BIGO_UNCONFIRMED_REMINDER_CFG, JSON.stringify(next));
    return next;
  }

  public getVietQrDefaultNote(): string {
    return (this.db.getSetting(KEY_VIETQR_DEFAULT_NOTE) ?? "").trim();
  }

  public getDebtReportGroupId(): string | null {
    const raw = (this.db.getSetting(KEY_DEBT_REPORT_GROUP_ID) ?? "").trim();
    return raw || null;
  }

  public getPublicSettings(): AppSettings {
    const apiKey = this.getGeminiApiKey();
    const { minMs, maxMs } = this.getBotDelayRange();
    const bridgeToken = this.getBcmsBridgeToken();
    const bcmsCreds = this.getBcmsCredentials();
    const bigoCreds = this.getBigoCredentials();
    return {
      geminiApiKeyConfigured: Boolean(apiKey),
      geminiApiKeyMasked: maskSecret(apiKey),
      geminiModel: this.getGeminiModel(),
      autoApproveConfidence: this.getAutoApproveConfidence(),
      botMinDelayMs: minMs,
      botMaxDelayMs: maxMs,
      requireBankAccountMatch: this.getRequireBankAccountMatch(),
      autoTrustGroupCreator: this.getAutoTrustGroupCreator(),
      allowCtvCheckDebt: this.getAllowCtvCheckDebt(),
      bcmsMaxKcPerTask: this.getBcmsMaxKcPerTask(),
      bcmsMaxKcPerHour: this.getBcmsMaxKcPerHour(),
      bcmsBridgeTokenMasked: maskSecret(bridgeToken) || "****",
      bcmsGlobalApprovePending: this.getBcmsGlobalApprovePending(),
      hasBcmsCredentials: Boolean(bcmsCreds),
      bcmsUsernameMasked: maskUsername(bcmsCreds?.username ?? null),
      bcmsAutoRelogin: this.getBcmsAutoRelogin(),
      hasBigoCredentials: Boolean(bigoCreds),
      bigoPhoneMasked: maskPhone(bigoCreds?.phone ?? null),
      bigoAutoRelogin: this.getBigoAutoRelogin(),
      bigoDefaultBeanRateTiers: this.getDefaultBeanRateTiers(),
      vietqrDefaultNote: this.getVietQrDefaultNote(),
      debtReportGroupId: this.getDebtReportGroupId(),
    };
  }

  public updateSettings(patch: {
    geminiApiKey?: string;
    geminiModel?: string;
    autoApproveConfidence?: number;
    botMinDelayMs?: number;
    botMaxDelayMs?: number;
    requireBankAccountMatch?: boolean;
    autoTrustGroupCreator?: boolean;
    allowCtvCheckDebt?: boolean;
    bcmsMaxKcPerTask?: number;
    bcmsMaxKcPerHour?: number;
    bcmsGlobalApprovePending?: boolean;
    bcmsUsername?: string;
    bcmsPassword?: string;
    bcmsAutoRelogin?: boolean;
    bigoPhone?: string;
    bigoPassword?: string;
    bigoAutoRelogin?: boolean;
    bigoDefaultBeanRateTiers?: BeanRateTier[];
    vietqrDefaultNote?: string;
    debtReportGroupId?: string | null;
  }): AppSettings {
    if (patch.geminiApiKey !== undefined) {
      this.db.setSetting(KEY_GEMINI_API_KEY, patch.geminiApiKey.trim());
    }
    if (patch.geminiModel !== undefined && patch.geminiModel.trim()) {
      this.db.setSetting(KEY_GEMINI_MODEL, patch.geminiModel.trim());
    }
    if (patch.autoApproveConfidence !== undefined) {
      const clamped = Math.min(1, Math.max(0.5, Number(patch.autoApproveConfidence)));
      this.db.setSetting(KEY_AUTO_APPROVE, String(clamped));
    }
    if (patch.botMinDelayMs !== undefined) {
      const val = Math.max(0, Math.round(patch.botMinDelayMs));
      this.db.setSetting(KEY_MIN_DELAY, String(val));
    }
    if (patch.botMaxDelayMs !== undefined) {
      const val = Math.max(0, Math.round(patch.botMaxDelayMs));
      this.db.setSetting(KEY_MAX_DELAY, String(val));
    }
    if (patch.requireBankAccountMatch !== undefined) {
      this.db.setSetting(KEY_REQUIRE_BANK_MATCH, String(Boolean(patch.requireBankAccountMatch)));
    }
    if (patch.autoTrustGroupCreator !== undefined) {
      this.db.setSetting(KEY_AUTO_TRUST_CREATOR, String(Boolean(patch.autoTrustGroupCreator)));
    }
    if (patch.allowCtvCheckDebt !== undefined) {
      this.db.setSetting(KEY_ALLOW_CTV_CHECK_DEBT, String(Boolean(patch.allowCtvCheckDebt)));
    }
    if (patch.bcmsMaxKcPerTask !== undefined) {
      const val = Math.max(1_000, Math.round(patch.bcmsMaxKcPerTask));
      this.db.setSetting(KEY_BCMS_MAX_KC_TASK, String(val));
    }
    if (patch.bcmsMaxKcPerHour !== undefined) {
      const val = Math.max(1_000, Math.round(patch.bcmsMaxKcPerHour));
      this.db.setSetting(KEY_BCMS_MAX_KC_HOUR, String(val));
    }
    if (patch.bcmsGlobalApprovePending !== undefined) {
      this.db.setSetting(KEY_BCMS_GLOBAL_APPROVE, String(Boolean(patch.bcmsGlobalApprovePending)));
    }
    if (patch.bcmsUsername !== undefined && patch.bcmsPassword !== undefined) {
      if (patch.bcmsUsername.trim() && patch.bcmsPassword) {
        this.setBcmsCredentials(patch.bcmsUsername, patch.bcmsPassword);
      } else if (!patch.bcmsUsername.trim() && !patch.bcmsPassword) {
        this.clearBcmsCredentials();
      }
    }
    if (patch.bcmsAutoRelogin !== undefined) {
      this.db.setSetting(KEY_BCMS_AUTO_RELOGIN, String(Boolean(patch.bcmsAutoRelogin)));
    }
    if (patch.bigoPhone !== undefined && patch.bigoPassword !== undefined) {
      if (patch.bigoPhone.trim() && patch.bigoPassword) {
        this.setBigoCredentials(patch.bigoPhone, patch.bigoPassword);
      } else if (!patch.bigoPhone.trim() && !patch.bigoPassword) {
        this.clearBigoCredentials();
      }
    }
    if (patch.bigoAutoRelogin !== undefined) {
      this.db.setSetting(KEY_BIGO_AUTO_RELOGIN, String(Boolean(patch.bigoAutoRelogin)));
    }
    if (patch.bigoDefaultBeanRateTiers !== undefined) {
      this.setDefaultBeanRateTiers(patch.bigoDefaultBeanRateTiers);
    }
    if (patch.vietqrDefaultNote !== undefined) {
      this.db.setSetting(KEY_VIETQR_DEFAULT_NOTE, patch.vietqrDefaultNote.trim().slice(0, 50));
    }
    if (patch.debtReportGroupId !== undefined) {
      this.db.setSetting(KEY_DEBT_REPORT_GROUP_ID, (patch.debtReportGroupId ?? "").trim());
    }
    return this.getPublicSettings();
  }
}
